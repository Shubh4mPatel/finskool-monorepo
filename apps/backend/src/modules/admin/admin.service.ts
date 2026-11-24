import { createRequire } from 'module'
import { queuePushFor } from '../../lib/push.js'
import { randomUUID } from 'crypto'
import bcrypt from 'bcryptjs'
import type { PrismaClient, Prisma } from '../../generated/prisma/client.js'
import {
  assertSuperAdmin,
  assertCommunityAccessFromToken,
  assertMemberAccess,
  getCommunityAdminIds,
  hasCommunityAccess,
  hasMemberAccess,
} from '../../lib/community-access.js'
import { generateUploadUrl } from '../../lib/minio.js'
import { assertNotBlocked, findCommunityBlock } from '../../lib/community-block.js'
import { isReduction } from '../../lib/subscription-reduction.js'
import { recomputeActiveSubCount } from '../../lib/community-stats.js'
import {
  notificationsQueue,
  enqueueWelcomeKitEmail,
  WELCOME_EMAIL_JOB,
  SUBSCRIPTION_EXTENDED_EMAIL_JOB,
  COMMUNITY_ADDED_EMAIL_JOB,
  COMMUNITY_ACCESS_REMOVED_EMAIL_JOB,
  COMMUNITY_BLOCKED_EMAIL_JOB,
  COMMUNITY_UNBLOCKED_EMAIL_JOB,
  MEMBER_SUSPENDED_EMAIL_JOB,
  MEMBER_PASSWORD_RESET_EMAIL_JOB,
  MEMBER_REINSTATED_EMAIL_JOB,
  NOTIFICATIONS_PUBSUB_CHANNEL,
} from '../../lib/queue.js'
import type { LiveNotificationEvent } from '../../lib/queue.js'
import { BadRequestError, ConflictError, NotFoundError, ForbiddenError } from '../../shared/errors/index.js'
import { logger } from '../../shared/logger.js'
import { normalizePhone } from '../../lib/phone.js'
import { assertBannerImage } from '../../lib/banner-image.js'
import { toVideoDTO, toMediaShape } from '../posts/posts.service.js'
import { ensureFreeSubscription } from '../../lib/free-community.js'
import { formatEmailDate } from '../../lib/email-templates.js'
import { routingData, RoutingModule, subscriptionRouting } from '../../lib/notification-routing.js'
import { NotificationType } from '../notifications/notifications.dto.js'
import redis from '../../lib/redis.js'
import { notExpired } from '../../lib/subscription-expiry.js'
import { membersToXlsx } from './members.xlsx.js'
import type {
  DuplicateStrategy,
  ImportSummaryDTO,
  ImportRowDTO,
  CommentNotificationItemDTO,
  CommentNotificationListDTO,
  MarkAllRepliedDTO,
  PostThreadSummaryDTO,
  AddMemberDTO,
  AddMemberResultDTO,
  ExtendSubscriptionDTO,
  ExtendSubscriptionResultDTO,
  DeleteMemberResultDTO,
  BulkDeleteMembersResultDTO,
  SuspendMemberResultDTO,
  CommunityBlockResultDTO,
  MemberStatsDTO,
  MemberCommunityBlockDTO,
  RevokeSuspensionResultDTO,
  CommunityDTO,
  CreateCommunityDTO,
  UpdateCommunityDTO,
  AdminUserDTO,
  AdminListDTO,
  AdminListFilters,
  CreateAdminDTO,
  UpdateAdminAccessDTO,
  MemberListFilters,
  MemberExportFilters,
  MemberListDTO,
  MemberItemDTO,
  MemberSubscriptionDTO,
  MemberStatus,
  MemberDisplayStatus,
  UpdateMemberDTO,
  ValidateImportRowInput,
  ValidateImportRowResult,
  ValidateImportDTO,
  PlanDTO,
  CreatePlanDTO,
  UpdatePlanDTO,
} from './admin.dto.js'

const _require = createRequire(import.meta.url)
const XLSX = _require('xlsx') as {
  read(data: Buffer, opts: object): { SheetNames: string[]; Sheets: Record<string, unknown> }
  utils: { sheet_to_json<T>(ws: unknown, opts?: object): T[] }
}

// Prisma's `contains` passes % and _ straight into LIKE, so a search for "100%" would match everything.
const escapeLike = (s: string): string => s.replace(/[\\%_]/g, '\\$&')

function slugify(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}


// Largest payment a sheet row may carry (the column holds 8 digits before the decimals).
const MAX_IMPORT_PAYMENT = 99_999_999

/** A short, safe reason for the import report; the full error goes to the log, never to the admin's screen. */
function rowFailureReason(err: unknown): string {
  const code = (err as { code?: string } | null)?.code
  if (code === 'P2002') return 'A member with this phone number or email address already exists'
  if (code === 'P2000') return 'A value in this row is too long'
  if (code === 'P2020') return 'A number in this row is too large'
  return 'This row could not be saved'
}

/**
 * A sheet date. Exactly `YYYY-MM-DD` and a real calendar day, from the year 2000 on; anything else is null. There is no
 * fallback to `new Date(text)`: it would quietly read `02/08/2027` as 8 Feb or 2 Aug and `15 Jan 2026` in the server's
 * timezone, so a format that does not match is refused instead of converted. Returned as UTC midnight, which is what
 * the `@db.Date` columns store.
 */
export function parseStrictDate(raw: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim())
  if (!m) return null
  const [year, month, day] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const d = new Date(Date.UTC(year, month - 1, day))
  if (year < 2000 || d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null
  return d
}

/** Today's calendar day in India (the day an admin is adding people, as the emails use), as UTC midnight to compare with sheet dates. */
export function todayInIndia(now: Date = new Date()): Date {
  const [y, m, d] = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).split('-').map(Number) as [number, number, number]
  return new Date(Date.UTC(y, m - 1, d))
}

const isoDay = (d: Date): string => d.toISOString().slice(0, 10)

/**
 * The rule for the dates of a subscription an admin adds: Paid on may be today or any day in the past, never the future;
 * Valid must be after today. Together that also puts Valid after Paid on, so there is no separate check for it.
 * Returns the reason, or null when the dates are fine. `validUntil` is null for the free community, which has no expiry.
 */
export function subscriptionDatesProblem(paidOn: Date | null, validUntil: Date | null, today: Date = todayInIndia()): string | null {
  if (paidOn && paidOn > today) return `Paid on cannot be in the future (got ${isoDay(paidOn)}); use today or an earlier day`
  if (validUntil && validUntil <= today) return `Valid must be after today (got ${isoDay(validUntil)})`
  return null
}

const badDateReason = (label: string, raw: string): string =>
  `${label} must be YYYY-MM-DD${raw.trim() ? ` (got "${raw.trim().slice(0, 30)}")` : ' (it is empty)'}`

/**
 * The calendar day of an .xlsx date cell. The spreadsheet library builds the Date in the server's local time, and in some
 * timezones a few seconds before midnight (in India an 8 Nov cell arrives as 23:59:50 on 7 Nov), so neither toISOString
 * (UTC) nor the plain local fields reliably give the day the cell shows. Nudging it five minutes forward lands past
 * midnight whichever way it was off, and a cell that holds a time of day keeps its day.
 */
export function sheetDay(d: Date): string {
  const t = new Date(d.getTime() + 5 * 60 * 1000)
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`
}

/**
 * One sheet cell as text, exactly as written. The only thing converted is a cell the spreadsheet itself holds as a date
 * (an .xlsx date cell), which has no text format to misread and is written out as `YYYY-MM-DD`.
 */
function sheetCellText(v: unknown): string {
  if (v instanceof Date) return isNaN(v.getTime()) ? '' : sheetDay(v)
  return String(v ?? '').trim()
}

/**
 * Why a new end date is refused, or null when it is fine. Once a plan is running its end date can only move later (or
 * stay): shortening the time a member has paid for is not something an admin can do. A plan that has already ended is
 * not running, so renewing it to any future date is fine.
 */
export function planReductionProblem(previousEnd: Date | null, newEnd: Date | null, today: Date = todayInIndia()): string | null {
  if (!newEnd || !isReduction(previousEnd, newEnd, today)) return null
  return `A running plan cannot be shortened: it runs until ${isoDay(previousEnd)}, and ${isoDay(newEnd)} is earlier`
}

const squashName = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase()

/**
 * Rows of one sheet that give the same phone number two different names, keyed by row number, with the reason to show.
 * A phone is one member, so the sheet cannot say it is both "Asha Rao" and "Bhavna Shah": every row of such a phone is
 * refused until the admin settles on one name. The same phone with the same name (one member in several communities)
 * is fine, and names are compared ignoring case and extra spaces. Rows without a usable phone or name are left to their
 * own checks.
 */
export function phoneNameConflicts(rows: { rowNum: number; phone: string; name: string }[]): Map<number, string> {
  const byPhone = new Map<string, { rowNum: number; name: string }[]>()
  for (const r of rows) {
    const phone = normalizePhone(r.phone)
    if (!phone || !r.name.trim()) continue
    byPhone.set(phone, [...(byPhone.get(phone) ?? []), { rowNum: r.rowNum, name: r.name.trim() }])
  }
  const conflicts = new Map<number, string>()
  for (const group of byPhone.values()) {
    if (new Set(group.map(g => squashName(g.name))).size < 2) continue
    for (const r of group) {
      const other = group.find(g => squashName(g.name) !== squashName(r.name))!
      conflicts.set(
        r.rowNum,
        `Same phone number as row ${other.rowNum} but a different name ("${other.name}" there, "${r.name}" here): use one name for this phone number`,
      )
    }
  }
  return conflicts
}

const FREE_COMMUNITY_PRICE_REASON = 'The free community has no price: leave Payment blank or 0'

interface ImportTerms {
  payment: number
  paidOn: Date | null
  /** null for the free community, which has no expiry. */
  validUntil: Date | null
}

/**
 * What a sheet row asks for, checked the same way by the file import, the reviewed-rows import and the preview.
 * Paid community: a payment above 0, a `Paid on` date and a `Valid` date, all required. Free community: payment
 * blank/0, and `Paid on` and `Valid` are not asked for and not checked (a free member has no payment or expiry to
 * record, so anything typed in those cells is ignored). `payment` is NaN when the cell could not be read as a number.
 */
function resolveImportTerms(
  isFree: boolean,
  payment: number,
  validRaw: string,
  paidOnRaw: string,
): { terms: ImportTerms } | { error: string } {
  if (isFree) {
    // A minus sign reaches here as NaN (see importUsers); it is not "no price", it is a wrong cell.
    if (isNaN(payment) || payment < 0) return { error: 'Invalid payment amount' }
    if (payment > 0) return { error: FREE_COMMUNITY_PRICE_REASON }
    return { terms: { payment: 0, paidOn: null, validUntil: null } }
  }
  if (isNaN(payment) || payment <= 0 || payment > MAX_IMPORT_PAYMENT) return { error: 'Invalid payment amount' }
  const paidOn = parseStrictDate(paidOnRaw)
  if (!paidOn) return { error: badDateReason('Paid on', paidOnRaw) }
  const validUntil = parseStrictDate(validRaw)
  if (!validUntil) return { error: badDateReason('Valid', validRaw) }
  const problem = subscriptionDatesProblem(paidOn, validUntil)
  if (problem) return { error: problem }
  return { terms: { payment, paidOn, validUntil } }
}

/**
 * The payment, paid-on day and expiry to store for a new subscription. The free community has no price, payment date or
 * expiry, so none of them is required, checked or stored for it (whatever is sent is ignored); every other community
 * needs all three.
 */
function subscriptionTerms(
  community: { isFree: boolean },
  input: { payment?: number | undefined; validUntil?: string | undefined; paidOn?: string | undefined },
): { payment: number; paidOn: Date | null; validUntil: Date | null } {
  if (community.isFree) return { payment: 0, paidOn: null, validUntil: null }
  if (input.payment === undefined) throw new BadRequestError('Payment is required')
  if (!input.paidOn) throw new BadRequestError('Paid on is required')
  if (!input.validUntil) throw new BadRequestError('Valid until is required')
  const paidOn = new Date(input.paidOn)
  const validUntil = new Date(input.validUntil)
  // Same rule as an import: Valid is after today (and after Paid on), and Paid on is never in the future.
  const problem = subscriptionDatesProblem(paidOn, validUntil)
  if (problem) throw new BadRequestError(problem)
  return { payment: input.payment, paidOn, validUntil }
}

/** `Active until <date>.`, or a plain line for the free community, which never expires. */
const activeUntilLine = (validUntil: Date | null, prefix = ''): string =>
  validUntil ? `${prefix}Active until ${formatEmailDate(validUntil)}.` : `${prefix}You now have access.`

/**
 * Whether a member has a paid subscription that is switched on and not past its valid-till date. The free community
 * never counts (it has no expiry, so every member would look active), and only each community's current row is passed
 * in. The same rule as the "Active subscription" / "Expired" filter, so the Status pill and the filter always agree.
 */
type SubscriptionForOrder = {
  communityId: string
  validUntil: Date | null
  paidOn: Date | null
  isActive: boolean
  community: { isFree: boolean }
}

/**
 * The subscription the admin's filters are about, so a member's row can lead with it. A member with several communities
 * is listed once, headed by one subscription; without this that is just the newest one, so "Expiring in 7 days" could
 * head a row with the plan that is not expiring. Returns null when no filter is about a subscription.
 */
function subscriptionPreference(
  f: Pick<MemberExportFilters, 'communityId' | 'communityIds' | 'validFrom' | 'validTo' | 'paidFrom' | 'paidTo' | 'expiringIn7Days' | 'hasActiveSubscription'>,
  today: Date,
): ((s: SubscriptionForOrder) => boolean) | null {
  const checks: ((s: SubscriptionForOrder) => boolean)[] = []
  if (f.communityId) checks.push(s => s.communityId === f.communityId)
  else if (f.communityIds) checks.push(s => f.communityIds!.includes(s.communityId))
  if (f.validFrom || f.validTo) {
    const from = f.validFrom ? new Date(f.validFrom) : null
    const to = f.validTo ? new Date(f.validTo) : null
    checks.push(s => s.validUntil !== null && (!from || s.validUntil >= from) && (!to || s.validUntil <= to))
  }
  if (f.paidFrom || f.paidTo) {
    const from = f.paidFrom ? new Date(f.paidFrom) : null
    const to = f.paidTo ? new Date(f.paidTo) : null
    checks.push(s => s.paidOn !== null && (!from || s.paidOn >= from) && (!to || s.paidOn <= to))
  }
  if (f.expiringIn7Days) {
    const windowEnd = new Date(today)
    windowEnd.setDate(today.getDate() + 7)
    checks.push(s => s.isActive && s.validUntil !== null && s.validUntil >= today && s.validUntil <= windowEnd)
  }
  if (f.hasActiveSubscription === true) {
    checks.push(s => s.isActive && (s.validUntil === null || s.validUntil >= today) && (f.communityId ? true : !s.community.isFree))
  }
  return checks.length > 0 ? s => checks.every(check => check(s)) : null
}

/** Whether a member has any current paid subscription, running or lapsed. Members with only the free community have none. */
function hasPaidSubscription(currentSubs: { community: { isFree: boolean } }[]): boolean {
  return currentSubs.some(s => !s.community.isFree)
}

function hasRunningPaidSubscription(
  currentSubs: { isActive: boolean; validUntil: Date | null; community: { isFree: boolean } }[],
  today: Date,
): boolean {
  return currentSubs.some(s => s.isActive && !s.community.isFree && (s.validUntil === null || s.validUntil >= today))
}

/**
 * The member's sign-up state for the admin screens: 'pending' until they have set a password in the app. Once they
 * have, 'registered' for a member an admin added, and null for one who found the app themselves (they have no
 * admin-side phone record, which is how the list tells the two apart).
 */
function signUpStatus(passwordHash: string | null, ap: { status: 'pending' | 'registered' } | null): 'pending' | 'registered' | null {
  if (passwordHash === null) return 'pending'
  return ap ? 'registered' : null
}

/** Which community blocks count for a member's status: the picked community, else the admin's communities, else any. */
interface BlockScope {
  communityId?: string | undefined
  communityIds?: string[] | undefined
}

const inBlockScope = (scope: BlockScope, communityId: string): boolean =>
  scope.communityId ? communityId === scope.communityId : scope.communityIds ? scope.communityIds.includes(communityId) : true

/** The status the Members page shows (see MemberDisplayStatus): deleted, then suspended (account or community block), then pending, else active. */
function displayStatusOf(
  user: { status: 'active' | 'suspended' | 'deleted'; passwordHash: string | null },
  blockedCommunityIds: string[],
  scope: BlockScope,
): MemberDisplayStatus {
  if (user.status === 'deleted') return 'deleted'
  if (user.status === 'suspended' || blockedCommunityIds.some(id => inBlockScope(scope, id))) return 'suspended'
  return user.passwordHash === null ? 'pending' : 'active'
}

export class AdminService {
  constructor(private readonly db: PrismaClient) {}

  async importUsers(
    buffer: Buffer,
    adminId: string,
    strategy: DuplicateStrategy,
    accessibleCommunityIds: string[] | null,
  ): Promise<ImportSummaryDTO> {
    // raw: true keeps CSV text exactly as written (the default turns `2027-02-08` into a serial number and `+91…` into
    // a number before it can be checked); cellDates: true makes real .xlsx date cells Dates, written out by sheetCellText.
    const workbook = XLSX.read(buffer, { type: 'buffer', raw: true, cellDates: true })

    // SheetNames[0] is string | undefined with noUncheckedIndexedAccess
    const sheetName = workbook.SheetNames[0]
    if (!sheetName) throw new BadRequestError('The uploaded file contains no sheets')
    const sheet = workbook.Sheets[sheetName]

    const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: '' })

    // normalize header keys (trim whitespace — CSV has "Valid " with trailing space)
    const rows: Record<string, string>[] = rawRows.map(rawRow =>
      Object.fromEntries(
        Object.entries(rawRow).map(([k, v]) => [k.trim(), sheetCellText(v)]),
      ),
    )

    const summary: ImportSummaryDTO = {
      total: rows.length,
      created: 0,
      updated: 0,
      skipped: 0,
      errors: [],
    }

    const communities = await this.db.community.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, isFree: true },
    })
    let notifyCommunityId: string | null = null
    // A phone given two different names is refused on every row it appears in (see phoneNameConflicts).
    const nameConflicts = phoneNameConflicts(
      rows.map((row, i) => ({ rowNum: i + 2, phone: row['Contact Number'] ?? '', name: row['Name'] ?? '' })),
    )

    // use entries() so we get index + element without noUncheckedIndexedAccess issues
    for (const [i, row] of rows.entries()) {
      const rowNum = i + 2 // +1 for header, +1 for 1-based index

      const rawPhone = row['Contact Number'] ?? ''
      const phone = normalizePhone(rawPhone)
      if (!phone) {
        summary.errors.push({ row: rowNum, phone: rawPhone, reason: 'Invalid phone number' })
        continue
      }

      const rawService = row['Service'] ?? ''
      // exact case-insensitive match — ambiguous values flagged as errors
      const community = communities.find(
        c => c.name.toLowerCase() === rawService.toLowerCase(),
      )
      if (!community) {
        summary.errors.push({
          row: rowNum,
          phone,
          reason: `No community matched "${rawService}" — fix the CSV and re-import`,
        })
        continue
      }
      if (!hasCommunityAccess(accessibleCommunityIds, community.id)) {
        summary.errors.push({ row: rowNum, phone, reason: `You do not have access to community "${community.name}"` })
        continue
      }
      // "₹1,000" and "1000.50" are fine; a minus sign is not (stripping it would turn -5 into 5).
      // A blank Payment is only meant for the free community (it means 0).
      const rawPaymentCell = row['Payment'] ?? ''
      const rawPayment = rawPaymentCell.replace(/[^0-9.]/g, '')
      const payment = /-/.test(rawPaymentCell) ? NaN : rawPayment === '' ? (community.isFree ? 0 : NaN) : parseFloat(rawPayment)
      // The free community has no price and no expiry; a paid one needs both. Dates must be exactly YYYY-MM-DD.
      const resolved = resolveImportTerms(community.isFree, payment, row['Valid'] ?? '', row['Paid on'] ?? '')
      if ('error' in resolved) {
        summary.errors.push({ row: rowNum, phone, reason: resolved.error })
        continue
      }
      const { paidOn, validUntil } = resolved.terms
      const name = row['Name'] ?? ''
      if (name.length < 1 || name.length > 100) {
        summary.errors.push({ row: rowNum, phone, reason: 'Name is required and can be at most 100 characters' })
        continue
      }
      const nameConflict = nameConflicts.get(rowNum)
      if (nameConflict) {
        summary.errors.push({ row: rowNum, phone, reason: nameConflict })
        continue
      }

      // Email is optional — blank is fine, but a non-blank value must be well-formed. Written
      // as null (not ''), since User.email is unique: two blank rows both writing '' would
      // collide, but Postgres allows any number of actual NULLs under a unique constraint.
      const rawEmail = (row['Email'] ?? '').toLowerCase().trim()
      if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        summary.errors.push({ row: rowNum, phone, reason: 'Invalid email address' })
        continue
      }
      if (rawEmail.length > 255) {
        summary.errors.push({ row: rowNum, phone, reason: 'Email address is too long' })
        continue
      }
      const email = rawEmail || null

      try {
        const existingUser = await this.db.user.findUnique({ where: { phone } })
        const existingAp = await this.db.approvedPhone.findUnique({ where: { phone } })

        // A user can have multiple historical subscription rows per community (renewals) —
        // only the current active one is relevant for import skip/overwrite
        const existingSub = existingUser
          ? await this.db.subscription.findFirst({
              where: { userId: existingUser.id, communityId: community.id, isActive: true },
            })
          : null

        // An admin account is never a member: a sheet row must not hand it a subscription or rename it.
        if (existingUser && existingUser.role === 'admin') {
          summary.errors.push({ row: rowNum, phone, reason: 'This phone number belongs to an admin account' })
          continue
        }
        // Suspended from this community: the sheet can't hand the access back, the suspension has to be revoked first.
        if (existingUser && (await findCommunityBlock(this.db, existingUser.id, community.id))) {
          summary.errors.push({ row: rowNum, phone, reason: 'Member is suspended from this community — revoke the suspension first' })
          continue
        }
        // An email already used by a different account would fail the unique key halfway through the file.
        if (email && (!existingUser || existingUser.passwordHash === null)) {
          const emailOwner = await this.db.user.findUnique({ where: { email }, select: { id: true } })
          if (emailOwner && emailOwner.id !== existingUser?.id) {
            summary.errors.push({ row: rowNum, phone, reason: 'This email address already belongs to another member' })
            continue
          }
        }

        // A suspended/deleted member who isn't already in one of this admin's communities
        // can't be revived or added to by them — same rule as reviveAndAddMember.
        if (
          existingUser && existingUser.status !== 'active' && !existingSub &&
          !(await hasMemberAccess(this.db, accessibleCommunityIds, existingUser.id))
        ) {
          summary.errors.push({ row: rowNum, phone, reason: `Member is ${existingUser.status} and belongs to another community` })
          continue
        }

        // The free community: members already have it (ensureFreeSubscription below), with no dates or price to overwrite.
        if (existingSub && community.isFree) {
          summary.skipped++
          continue
        }

        if (existingSub) {
          // This (user + community) combo has an active subscription — skip or overwrite based on strategy
          if (strategy === 'skip') {
            summary.skipped++
            continue
          }
          // A running plan only ever moves later: a sheet cannot take time away from a member.
          const reduction = planReductionProblem(existingSub.validUntil, validUntil)
          if (reduction) {
            summary.errors.push({ row: rowNum, phone, reason: reduction })
            continue
          }
          // overwrite: update subscription dates; update user info only if not yet registered
          await this.db.$transaction(async tx => {
            await tx.subscription.update({
              where: { id: existingSub.id },
              data: { payment, paidOn, validUntil },
            })
            if (existingUser && !existingUser.passwordHash) {
              await tx.user.update({ where: { id: existingUser.id }, data: { name, email } })
            }
            if (existingAp) {
              await tx.approvedPhone.update({ where: { phone }, data: { name, email, addedBy: adminId } })
            }
          })
          summary.updated++
          if (!notifyCommunityId) notifyCommunityId = community.id
        } else if (existingUser && existingUser.status === 'deleted') {
          // A previously-deleted member coming back — revive them (see reviveMember's own
          // doc comment for exactly what "revive" does/doesn't reset) rather than just
          // quietly re-subscribing a dead account. Note: no longer gated on existingAp —
          // a self-registered-then-deleted user has no ApprovedPhone row at all, and
          // reviveMember's upsert handles that (creates one) same as any other revive path.
          const revived = await this.db.$transaction(async tx => {
            const r = await this.reviveMember(tx, existingUser, phone, name, email, adminId)
            await ensureFreeSubscription(tx, existingUser.id)
            return r
          })
          await this.createImportedSubscription(this.db, existingUser.id, community.id, { payment, paidOn, validUntil })
          summary.created++
          if (!notifyCommunityId) notifyCommunityId = community.id

          if (email && (revived.wasAlreadyRegistered || validUntil)) {
            try {
              await notificationsQueue.add(
                revived.wasAlreadyRegistered ? MEMBER_REINSTATED_EMAIL_JOB : WELCOME_EMAIL_JOB,
                revived.wasAlreadyRegistered || !validUntil
                  ? { toEmail: email, name }
                  : { toEmail: email, name, phone, communityName: community.name, validTill: validUntil.toISOString() },
                { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
              )
            } catch (err) {
              logger.error({ err, phone }, 'admin.importUsers: failed to enqueue revive email job')
            }
          }
          // They joined a community either way, so they get its welcome kit too (nothing is sent if it has none).
          if (email) await enqueueWelcomeKitEmail({ toEmail: email, name, communityId: community.id, ...(validUntil ? { validTill: validUntil.toISOString() } : {}) })
        } else if (existingUser) {
          // User exists (admin-added or self-registered) but NOT subscribed to this
          // community yet — add subscription only.
          await ensureFreeSubscription(this.db, existingUser.id)
          await this.createImportedSubscription(this.db, existingUser.id, community.id, { payment, paidOn, validUntil })
          summary.created++
          if (!notifyCommunityId) notifyCommunityId = community.id
          // An existing member joining another community gets that community's welcome kit (nothing is sent if it has none).
          const kitEmail = existingUser.email ?? email
          if (kitEmail) await enqueueWelcomeKitEmail({ toEmail: kitEmail, name: existingUser.name, communityId: community.id, ...(validUntil ? { validTill: validUntil.toISOString() } : {}) })
        } else {
          // Brand new user — create User + ApprovedPhone + Subscription in one transaction
          await this.db.$transaction(async tx => {
            const user = await tx.user.create({ data: { phone, name, email } })
            await tx.approvedPhone.create({ data: { phone, name, email, addedBy: adminId } })
            await ensureFreeSubscription(tx, user.id)
            await this.createImportedSubscription(tx, user.id, community.id, { payment, paidOn, validUntil })
          })
          summary.created++
          if (!notifyCommunityId) notifyCommunityId = community.id

          if (email && validUntil) {
            try {
              await notificationsQueue.add(
                WELCOME_EMAIL_JOB,
                { toEmail: email, name, phone, communityName: community.name, validTill: validUntil.toISOString() },
                { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
              )
            } catch (err) {
              logger.error({ err, phone }, 'admin.importUsers: failed to enqueue welcome email job')
            }
          }
          // The community's welcome kit (nothing is sent if it has none), whether or not there is an expiry.
          if (email) await enqueueWelcomeKitEmail({ toEmail: email, name, communityId: community.id, ...(validUntil ? { validTill: validUntil.toISOString() } : {}) })
        }
      } catch (err) {
        // One row's failure (a race on a unique key, a value the database refuses) must not sink the file.
        logger.warn({ err, row: rowNum }, 'admin.importUsers: row failed')
        summary.errors.push({ row: rowNum, phone, reason: rowFailureReason(err) })
      }
    }

    const targetCommunityId =
      notifyCommunityId ?? communities.find(c => hasCommunityAccess(accessibleCommunityIds, c.id))?.id ?? null
    if (targetCommunityId) {
      await this.notifyImportComplete(adminId, targetCommunityId, summary)
    } else {
      logger.warn({ adminId }, 'admin.importUsers: no community available for import-complete notification — skipped')
    }

    logger.info(summary, 'admin.importUsers: complete')
    return summary
  }

  async importUsersFromJSON(
    rows: ImportRowDTO[],
    adminId: string,
    strategy: DuplicateStrategy,
    // Row numbers (1-based, matching validateImport's rowNum) the admin explicitly
    // selected to revive on the review page — see validateImport's existingStatus.
    // A row matching a suspended/deleted user that ISN'T in this set is skipped
    // rather than silently reactivated.
    reviveRowNums: number[],
    accessibleCommunityIds: string[] | null,
  ): Promise<ImportSummaryDTO> {
    const reviveRowNumSet = new Set(reviveRowNums)
    const summary: ImportSummaryDTO = { total: rows.length, created: 0, updated: 0, skipped: 0, errors: [] }

    const communities = await this.db.community.findMany({ where: { deletedAt: null }, select: { id: true, name: true, isFree: true } })
    let notifyCommunityId: string | null = null
    // A phone given two different names is refused on every row it appears in (see phoneNameConflicts).
    const nameConflicts = phoneNameConflicts(rows.map((row, i) => ({ rowNum: i + 1, phone: row.phone, name: row.name })))

    for (const [i, row] of rows.entries()) {
      const rowNum = i + 1
      const rawPhone = normalizePhone(row.phone)
      if (!rawPhone) { summary.errors.push({ row: rowNum, phone: row.phone, reason: 'Invalid phone' }); continue }
      const phone: string = rawPhone
      const community = communities.find(c => c.name.toLowerCase() === row.service.toLowerCase())
      if (!community) {
        summary.errors.push({ row: rowNum, phone, reason: `Community "${row.service}" not found` })
        continue
      }
      if (!hasCommunityAccess(accessibleCommunityIds, community.id)) {
        summary.errors.push({ row: rowNum, phone, reason: `You do not have access to community "${community.name}"` })
        continue
      }
      const resolved = resolveImportTerms(community.isFree, row.payment, row.valid ?? '', row.paidOn ?? '')
      if ('error' in resolved) {
        summary.errors.push({ row: rowNum, phone, reason: resolved.error })
        continue
      }
      const { payment, paidOn, validUntil } = resolved.terms
      const nameConflict = nameConflicts.get(rowNum)
      if (nameConflict) {
        summary.errors.push({ row: rowNum, phone, reason: nameConflict })
        continue
      }
      const email = row.email ?? null

      try {
        const existingUser = await this.db.user.findUnique({ where: { phone } })
        if (existingUser && existingUser.role === 'admin') {
          summary.errors.push({ row: rowNum, phone, reason: 'This phone number belongs to an admin account' })
          continue
        }
        // Suspended from this community: the sheet can't hand the access back, the suspension has to be revoked first.
        if (existingUser && (await findCommunityBlock(this.db, existingUser.id, community.id))) {
          summary.errors.push({ row: rowNum, phone, reason: 'Member is suspended from this community — revoke the suspension first' })
          continue
        }
        const existingAp = await this.db.approvedPhone.findUnique({ where: { phone } })
        const existingSub = existingUser
          ? await this.db.subscription.findFirst({
              where: { userId: existingUser.id, communityId: community.id, isActive: true },
            })
          : null

        if (
          existingUser && existingUser.status !== 'active' && !existingSub &&
          !(await hasMemberAccess(this.db, accessibleCommunityIds, existingUser.id))
        ) {
          summary.errors.push({ row: rowNum, phone, reason: `Member is ${existingUser.status} and belongs to another community` })
          continue
        }

        if (existingSub && community.isFree) { summary.skipped++; continue }

        if (existingSub) {
          if (strategy === 'skip') { summary.skipped++; continue }
          // A running plan only ever moves later: a sheet cannot take time away from a member.
          const reduction = planReductionProblem(existingSub.validUntil, validUntil)
          if (reduction) {
            summary.errors.push({ row: rowNum, phone, reason: reduction })
            continue
          }
          await this.db.$transaction(async tx => {
            await tx.subscription.update({ where: { id: existingSub.id }, data: { payment, paidOn, validUntil } })
            if (existingUser && !existingUser.passwordHash) {
              await tx.user.update({ where: { id: existingUser.id }, data: { name: row.name, email } })
            }
            if (existingAp) {
              await tx.approvedPhone.update({ where: { phone }, data: { name: row.name, email, addedBy: adminId } })
            }
          })
          summary.updated++
          if (!notifyCommunityId) notifyCommunityId = community.id
        } else if (existingUser && existingUser.status !== 'active' && !reviveRowNumSet.has(rowNum)) {
          // Matches a suspended/deleted member, but the admin didn't select this row
          // to revive on the review page — skip rather than silently reactivate.
          // No longer gated on existingAp — a self-registered-then-suspended/deleted
          // user has no ApprovedPhone row at all, and still needs an explicit revive decision.
          summary.skipped++
          summary.errors.push({ row: rowNum, phone, reason: `Member is ${existingUser.status} — not selected to revive` })
          continue
        } else if (existingUser && existingUser.status !== 'active') {
          // Admin explicitly selected this row to revive (suspended or deleted member
          // coming back) — see reviveMember's own doc comment for exactly what gets reset.
          const revived = await this.db.$transaction(async tx => {
            const r = await this.reviveMember(tx, existingUser, phone, row.name, email, adminId)
            await ensureFreeSubscription(tx, existingUser.id)
            return r
          })
          await this.createImportedSubscription(this.db, existingUser.id, community.id, { payment, paidOn, validUntil })
          summary.created++
          if (!notifyCommunityId) notifyCommunityId = community.id

          if (email && (revived.wasAlreadyRegistered || validUntil)) {
            try {
              await notificationsQueue.add(
                revived.wasAlreadyRegistered ? MEMBER_REINSTATED_EMAIL_JOB : WELCOME_EMAIL_JOB,
                revived.wasAlreadyRegistered || !validUntil
                  ? { toEmail: email, name: row.name }
                  : { toEmail: email, name: row.name, phone, communityName: community.name, validTill: validUntil.toISOString() },
                { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
              )
            } catch (err) {
              logger.error({ err, phone }, 'admin.importUsersFromJSON: failed to enqueue revive email job')
            }
          }
          // They joined a community either way, so they get its welcome kit too (nothing is sent if it has none).
          if (email) await enqueueWelcomeKitEmail({ toEmail: email, name: row.name, communityId: community.id, ...(validUntil ? { validTill: validUntil.toISOString() } : {}) })
        } else if (existingUser) {
          // User exists (admin-added or self-registered) but NOT subscribed to this
          // community yet — add subscription only.
          await ensureFreeSubscription(this.db, existingUser.id)
          await this.createImportedSubscription(this.db, existingUser.id, community.id, { payment, paidOn, validUntil })
          summary.created++
          if (!notifyCommunityId) notifyCommunityId = community.id
          // An existing member joining another community gets that community's welcome kit (nothing is sent if it has none).
          const kitEmail = existingUser.email ?? email
          if (kitEmail) await enqueueWelcomeKitEmail({ toEmail: kitEmail, name: existingUser.name, communityId: community.id, ...(validUntil ? { validTill: validUntil.toISOString() } : {}) })
        } else {
          await this.db.$transaction(async tx => {
            const user = await tx.user.create({ data: { phone, name: row.name, email } })
            await tx.approvedPhone.create({ data: { phone, name: row.name, email, addedBy: adminId } })
            await ensureFreeSubscription(tx, user.id)
            await this.createImportedSubscription(tx, user.id, community.id, { payment, paidOn, validUntil })
          })
          summary.created++
          if (!notifyCommunityId) notifyCommunityId = community.id

          if (email && validUntil) {
            try {
              await notificationsQueue.add(
                WELCOME_EMAIL_JOB,
                { toEmail: email, name: row.name, phone, communityName: community.name, validTill: validUntil.toISOString() },
                { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
              )
            } catch (err) {
              logger.error({ err, phone }, 'admin.importUsersFromJSON: failed to enqueue welcome email job')
            }
          }
          // The community's welcome kit (nothing is sent if it has none), whether or not there is an expiry.
          if (email) await enqueueWelcomeKitEmail({ toEmail: email, name: row.name, communityId: community.id, ...(validUntil ? { validTill: validUntil.toISOString() } : {}) })
        }
      } catch (err) {
        logger.warn({ err, row: rowNum }, 'admin.importUsersFromJSON: row failed')
        summary.errors.push({ row: rowNum, phone, reason: rowFailureReason(err) })
      }
    }

    const targetCommunityId =
      notifyCommunityId ?? communities.find(c => hasCommunityAccess(accessibleCommunityIds, c.id))?.id ?? null
    if (targetCommunityId) {
      await this.notifyImportComplete(adminId, targetCommunityId, summary)
    } else {
      logger.warn({ adminId }, 'admin.importUsersFromJSON: no community available for import-complete notification — skipped')
    }

    logger.info(summary, 'admin.importUsersFromJSON: complete')
    return summary
  }

  private async notifyImportComplete(adminId: string, communityId: string, summary: ImportSummaryDTO): Promise<void> {
    const sourceId = randomUUID()
    const message = `${summary.errors.length} rows skipped. Review the error list.`
    try {
      await this.db.notification.create({
        data: {
          communityId,
          userId: adminId,
          type: NotificationType.ImportComplete,
          sourceId,
          title: `Import complete — ${summary.created} members added`,
          message,
          data: routingData({ module: RoutingModule.Members, id: communityId, communityId }),
        },
      })
      await redis.publish(
        NOTIFICATIONS_PUBSUB_CHANNEL,
        JSON.stringify({ userId: adminId, type: NotificationType.ImportComplete, communityId, message, sourceId } satisfies LiveNotificationEvent),
      )
    } catch (err) {
      logger.error({ err, adminId }, 'admin.notifyImportComplete: failed')
    }
  }

  async listCommentNotifications(
    accessibleCommunityIds: string[] | null,
    isReplied: boolean | undefined,
    cursor: string | undefined,
    limit: number,
  ): Promise<CommentNotificationListDTO> {
    const where = {
      ...(isReplied !== undefined ? { isReplied } : {}),
      ...(accessibleCommunityIds !== null ? { post: { communityId: { in: accessibleCommunityIds } } } : {}),
    }

    const rows = await this.db.commentNotification.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      take: limit + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        isReplied: true,
        repliedAt: true,
        createdAt: true,
        comment: {
          select: {
            id: true,
            content: true,
            createdAt: true,
            author: { select: { id: true, name: true, avatarUrl: true } },
          },
        },
        post: { select: { id: true, title: true, community: { select: { id: true, name: true } } } },
      },
    })

    const hasMore = rows.length > limit
    const page = hasMore ? rows.slice(0, limit) : rows

    const notifications: CommentNotificationItemDTO[] = page.map(r => ({
      id: r.id,
      isReplied: r.isReplied,
      repliedAt: r.repliedAt,
      createdAt: r.createdAt,
      comment: {
        id: r.comment.id,
        content: r.comment.content,
        createdAt: r.comment.createdAt,
        author: r.comment.author,
      },
      post: { id: r.post.id, title: r.post.title, communityId: r.post.community.id, communityName: r.post.community.name },
    }))

    const last = page.at(-1)
    return { notifications, nextCursor: hasMore && last ? last.id : null, hasMore }
  }

  async markNotificationReplied(accessibleCommunityIds: string[] | null, notificationId: string): Promise<CommentNotificationItemDTO> {
    const existing = await this.db.commentNotification.findUnique({
      where: { id: notificationId },
      select: { id: true, isReplied: true, post: { select: { communityId: true } } },
    })
    if (!existing) throw new NotFoundError('Notification not found')
    assertCommunityAccessFromToken(accessibleCommunityIds, existing.post.communityId)
    if (existing.isReplied) throw new BadRequestError('Notification already marked as replied')

    const updated = await this.db.commentNotification.update({
      where: { id: notificationId },
      data: { isReplied: true, repliedAt: new Date() },
      select: {
        id: true,
        isReplied: true,
        repliedAt: true,
        createdAt: true,
        comment: {
          select: {
            id: true,
            content: true,
            createdAt: true,
            author: { select: { id: true, name: true, avatarUrl: true } },
          },
        },
        post: { select: { id: true, title: true, community: { select: { id: true, name: true } } } },
      },
    })

    logger.info({ notificationId }, 'admin.markNotificationReplied')

    // Let other admins with this thread open on Unresolved Threads know it's
    // resolved, so they don't reply to something already handled.
    try {
      const adminIds = await getCommunityAdminIds(this.db, updated.post.community.id)
      await Promise.all(
        adminIds.map(adminId =>
          redis.publish(
            NOTIFICATIONS_PUBSUB_CHANNEL,
            JSON.stringify({
              userId: adminId,
              type: 'thread-resolved',
              communityId: updated.post.community.id,
              message: 'Thread marked as replied',
              sourceId: notificationId,
              postId: updated.post.id,
            } satisfies LiveNotificationEvent),
          ),
        ),
      )
    } catch (err) {
      logger.error({ err, notificationId }, 'admin.markNotificationReplied: failed to publish live thread-resolved notification')
    }

    return {
      id: updated.id,
      isReplied: updated.isReplied,
      repliedAt: updated.repliedAt,
      createdAt: updated.createdAt,
      comment: {
        id: updated.comment.id,
        content: updated.comment.content,
        createdAt: updated.comment.createdAt,
        author: updated.comment.author,
      },
      post: { id: updated.post.id, title: updated.post.title, communityId: updated.post.community.id, communityName: updated.post.community.name },
    }
  }

  async markAllNotificationsReplied(
    accessibleCommunityIds: string[] | null,
    communityId: string | undefined,
  ): Promise<MarkAllRepliedDTO> {
    if (communityId) assertCommunityAccessFromToken(accessibleCommunityIds, communityId)

    const postFilter = communityId
      ? { communityId }
      : accessibleCommunityIds !== null
        ? { communityId: { in: accessibleCommunityIds } }
        : undefined

    const result = await this.db.commentNotification.updateMany({
      where: {
        isReplied: false,
        ...(postFilter ? { post: postFilter } : {}),
      },
      data: { isReplied: true, repliedAt: new Date() },
    })

    logger.info({ communityId, count: result.count }, 'admin.markAllNotificationsReplied')
    return { count: result.count }
  }

  async listPendingPostThreads(
    accessibleCommunityIds: string[] | null,
    communityId: string | undefined,
    search: string | undefined,
  ): Promise<PostThreadSummaryDTO[]> {
    if (communityId) assertCommunityAccessFromToken(accessibleCommunityIds, communityId)

    const postFilter = communityId
      ? { communityId }
      : accessibleCommunityIds !== null
        ? { communityId: { in: accessibleCommunityIds } }
        : undefined

    const grouped = await this.db.commentNotification.groupBy({
      by: ['postId'],
      where: {
        isReplied: false,
        ...(postFilter ? { post: postFilter } : {}),
      },
      _count: { _all: true },
    })
    if (grouped.length === 0) return []

    const pendingCountByPost = new Map(grouped.map(g => [g.postId, g._count._all]))
    const term = search?.trim().replace(/^#/, '')

    const posts = await this.db.post.findMany({
      where: {
        id: { in: grouped.map(g => g.postId) },
        deletedAt: null,
        ...(term
          ? { OR: [{ title: { contains: term, mode: 'insensitive' } }, { tags: { hasSome: [term, `#${term}`] } }] }
          : {}),
      },
      orderBy: { publishedAt: 'desc' },
      select: {
        id: true,
        title: true,
        contentMd: true,
        imageUrls: true,
        videos: {
          orderBy: { position: 'asc' },
          select: { id: true, kind: true, url: true, externalId: true, title: true, thumbnailUrl: true, width: true, height: true, durationSec: true },
        },
        images: { orderBy: { position: 'asc' }, select: { url: true, width: true, height: true } },
        mediaWidth: true,
        mediaHeight: true,
        mediaRatio: true,
        mediaOrientation: true,
        tags: true,
        publishedAt: true,
        createdAt: true,
        community: { select: { id: true, name: true, badgeUrl: true } },
        author: { select: { name: true, avatarUrl: true } },
        _count: { select: { comments: { where: { deletedAt: null } } } },
      },
    })

    return posts.map(p => ({
      id: p.id,
      title: p.title,
      contentMd: p.contentMd,
      imageUrls: p.imageUrls,
      videos: p.videos.map(toVideoDTO),
      ...toMediaShape(p),
      tags: p.tags,
      publishedAt: p.publishedAt,
      createdAt: p.createdAt,
      communityId: p.community.id,
      communityName: p.community.name,
      communityBadgeUrl: p.community.badgeUrl,
      authorName: p.author.name,
      authorAvatarUrl: p.author.avatarUrl,
      totalComments: p._count.comments,
      pendingThreads: pendingCountByPost.get(p.id) ?? 0,
    }))
  }

  async validateImport(
    rows: ValidateImportRowInput[],
    accessibleCommunityIds: string[] | null,
  ): Promise<ValidateImportDTO> {
    const communities = await this.db.community.findMany({
      where: { deletedAt: null },
      select: { id: true, name: true, isFree: true },
    })
    const communityIdByName = new Map(communities.map(c => [c.name.toLowerCase(), c.id]))
    const freeCommunityIds = new Set(communities.filter(c => c.isFree).map(c => c.id))

    // Batch-fetch existing phones and emails from the DB
    const phones = rows.map(r => r.phone).filter(Boolean)
    const emails = rows.map(r => r.email).filter(Boolean)

    const [existingByPhone, existingByEmail, existingUsersByPhone] = await Promise.all([
      this.db.approvedPhone.findMany({
        where: { phone: { in: phones } },
        select: { phone: true, name: true },
      }),
      this.db.user.findMany({
        where: { email: { in: emails } },
        select: { email: true, phone: true, name: true },
      }),
      this.db.user.findMany({
        where: { phone: { in: phones } },
        select: { id: true, phone: true, status: true },
      }),
    ])

    const existingPhoneSet = new Set(existingByPhone.map(r => r.phone))
    const existingEmailMap = new Map(existingByEmail.map(r => [r.email, r]))
    const userStatusByPhone = new Map(existingUsersByPhone.map(u => [u.phone, u.status]))

    // A duplicate is a (phone, community) pair: one phone is one member, who can be in each community once. So a row
    // is a duplicate only if that phone already has an active subscription in that community, or an earlier row of this
    // same file is for the same phone and community. A known phone in another community is just being added.
    const phoneByUserId = new Map(existingUsersByPhone.map(u => [u.id, u.phone]))
    const activeSubs = existingUsersByPhone.length
      ? await this.db.subscription.findMany({
          where: { userId: { in: existingUsersByPhone.map(u => u.id) }, isActive: true },
          select: { userId: true, communityId: true, validUntil: true },
        })
      : []
    const memberKeys = new Set(activeSubs.map(sub => `${phoneByUserId.get(sub.userId)}|${sub.communityId}`))
    const endByKey = new Map(activeSubs.map(sub => [`${phoneByUserId.get(sub.userId)}|${sub.communityId}`, sub.validUntil]))
    const keysInFile = new Set<string>()
    // A phone given two different names is an error on every row it appears in (see phoneNameConflicts).
    const nameConflicts = phoneNameConflicts(rows.map(r => ({ rowNum: r.rowNum, phone: r.phone ?? '', name: r.name ?? '' })))

    const results: ValidateImportRowResult[] = rows.map(row => {
      const errors: string[] = []
      const nameConflict = nameConflicts.get(row.rowNum)
      if (nameConflict) errors.push(nameConflict)
      const warnings: string[] = []

      // Format validations
      if (!row.name?.trim()) errors.push('Name is required')

      if (!row.phone?.trim()) {
        errors.push('Phone is required')
      } else if (!normalizePhone(row.phone)) {
        errors.push('Invalid phone number')
      }

      // Email is optional — only checked for format when a value is actually provided.
      if (row.email?.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email.trim())) {
        errors.push('Invalid email address')
      }

      if (!row.service?.trim()) {
        errors.push('Service is required')
      } else {
        const communityId = communityIdByName.get(row.service.toLowerCase())
        if (!communityId) errors.push(`Community "${row.service}" not found`)
        else if (!hasCommunityAccess(accessibleCommunityIds, communityId)) {
          errors.push(`You do not have access to community "${row.service}"`)
        }
      }

      // Payment and dates: the same rules as the import itself (free: no price, Paid on or Valid, none of them checked;
      // paid: payment > 0 and a YYYY-MM-DD Paid on and Valid, all required).
      const rowCommunityId = communityIdByName.get(row.service?.toLowerCase() ?? '')
      const terms = resolveImportTerms(
        rowCommunityId !== undefined && freeCommunityIds.has(rowCommunityId),
        row.payment,
        row.valid ?? '',
        row.paidOn ?? '',
      )
      if ('error' in terms) errors.push(terms.error)

      // Duplicate checks (warnings, not errors)
      const phoneExists = existingPhoneSet.has(row.phone)
      const rowKey = rowCommunityId ? `${row.phone}|${rowCommunityId}` : null
      const duplicateInCommunity = rowKey !== null && memberKeys.has(rowKey)
      const repeatedInFile = rowKey !== null && keysInFile.has(rowKey)
      if (rowKey) keysInFile.add(rowKey)
      const memberKnown = userStatusByPhone.has(row.phone)
      const emailMatch = row.email ? existingEmailMap.get(row.email) : undefined
      const emailExistsDifferentPhone = emailMatch && emailMatch.phone !== row.phone
      const userStatus = userStatusByPhone.get(row.phone)
      const existingStatus = userStatus === 'suspended' || userStatus === 'deleted' ? userStatus : undefined

      if (existingStatus) {
        warnings.push(`Phone belongs to a ${existingStatus} member ("${existingByPhone.find(p => p.phone === row.phone)?.name ?? row.phone}") — select to revive, otherwise this row is skipped`)
      } else if (duplicateInCommunity) {
        warnings.push(`Already a member of ${row.service} — customer "${existingByPhone.find(p => p.phone === row.phone)?.name ?? row.phone}" will be updated based on strategy`)
      } else if (repeatedInFile) {
        warnings.push(`Same phone and community (${row.service}) as an earlier row in this file — this row will be updated based on strategy`)
      } else if (memberKnown && rowCommunityId) {
        warnings.push(`Existing member — will be added to ${row.service}`)
      }
      if (emailExistsDifferentPhone) {
        warnings.push(`Email already registered under a different phone (${emailMatch!.phone})`)
      }
      // Overwriting cannot shorten a running plan: such a row is refused when the file is imported with Overwrite.
      const reduction = duplicateInCommunity && 'terms' in terms && rowKey ? planReductionProblem(endByKey.get(rowKey) ?? null, terms.terms.validUntil) : null
      if (reduction) warnings.push(`${reduction}: with Overwrite this row is refused`)

      return {
        rowNum: row.rowNum,
        errors,
        warnings,
        isDuplicate: duplicateInCommunity || repeatedInFile || !!emailExistsDifferentPhone,
        existingStatus,
      }
    })

    return { results }
  }

  async listCommunities(accessibleCommunityIds: string[] | null): Promise<CommunityDTO[]> {
    const communities = await this.db.community.findMany({
      where: {
        deletedAt: null,
        ...(accessibleCommunityIds !== null ? { id: { in: accessibleCommunityIds } } : {}),
      },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        tags: true,
        type: true,
        whatsIncluded: true,
        coverImageUrl: true,
        badgeUrl: true,
        isFree: true,
        _count: { select: { subscriptions: { where: { isActive: true } } } },
      },
      orderBy: { name: 'asc' },
    })
    return communities.map(c => {
      const { _count, ...community } = c
      return { ...community, memberCount: _count.subscriptions }
    })
  }

  /**
   * Two live communities may not share a name (compared case-insensitively, ignoring outer spaces): the admin pickers
   * could not tell them apart and the member CSV import looks a community up by its name.
   */
  private async assertCommunityNameFree(name: string, excludeId?: string): Promise<void> {
    const wanted = name.trim().toLowerCase()
    const live = await this.db.community.findMany({ where: { deletedAt: null }, select: { id: true, name: true } })
    const clash = live.find(c => c.id !== excludeId && c.name.trim().toLowerCase() === wanted)
    if (clash) throw new ConflictError('A community with this name already exists', 'COMMUNITY_NAME_EXISTS')
  }

  async createCommunity(adminId: string, data: CreateCommunityDTO): Promise<CommunityDTO> {
    await assertSuperAdmin(this.db, adminId)

    const base = slugify(data.slug ?? data.name)
    if (!base) throw new BadRequestError('Name must contain at least one letter or number')
    await this.assertCommunityNameFree(data.name)

    if (data.coverImageUrl) await assertBannerImage(data.coverImageUrl, 'communities', 'cover image')

    let slug = base
    let suffix = 2
    while (await this.db.community.findUnique({ where: { slug } })) {
      slug = `${base}-${suffix}`
      suffix++
    }

    const community = await this.db.community.create({
      data: {
        createdBy: adminId,
        name: data.name,
        slug,
        description: data.description ?? null,
        tags: data.tags,
        type: data.type ?? null,
        whatsIncluded: data.whatsIncluded ?? [],
        coverImageUrl: data.coverImageUrl ?? null,
        badgeUrl: data.badgeUrl ?? null,
      },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        tags: true,
        type: true,
        whatsIncluded: true,
        coverImageUrl: true,
        badgeUrl: true,
        isFree: true,
      },
    })

    logger.info({ communityId: community.id, slug }, 'admin.createCommunity: success')
    return { ...community, memberCount: 0 }
  }

  async getCommunityUploadUrl(filename: string): Promise<{ uploadUrl: string; publicUrl: string }> {
    return generateUploadUrl(filename, 'communities')
  }

  async updateCommunity(adminId: string, communityId: string, data: UpdateCommunityDTO): Promise<CommunityDTO> {
    await assertSuperAdmin(this.db, adminId)

    const existing = await this.db.community.findUnique({ where: { id: communityId } })
    if (!existing || existing.deletedAt) throw new NotFoundError('Community not found')
    await this.assertCommunityNameFree(data.name, communityId)
    // Only a new cover is checked: an existing one that predates the 5:2 rule must not block other edits.
    if (data.coverImageUrl && data.coverImageUrl !== existing.coverImageUrl) {
      await assertBannerImage(data.coverImageUrl, 'communities', 'cover image')
    }

    const community = await this.db.community.update({
      where: { id: communityId },
      data: {
        name: data.name,
        description: data.description ?? null,
        tags: data.tags,
        // type and whatsIncluded are only changed when sent, so a form that does not edit them (the modal) keeps them.
        ...(data.type !== undefined && { type: data.type }),
        ...(data.whatsIncluded !== undefined && { whatsIncluded: data.whatsIncluded }),
        coverImageUrl: data.coverImageUrl ?? null,
        badgeUrl: data.badgeUrl ?? null,
      },
      select: {
        id: true,
        name: true,
        slug: true,
        description: true,
        tags: true,
        type: true,
        whatsIncluded: true,
        coverImageUrl: true,
        badgeUrl: true,
        isFree: true,
        _count: { select: { subscriptions: { where: { isActive: true } } } },
      },
    })

    logger.info({ communityId }, 'admin.updateCommunity: success')
    const { _count, ...rest } = community
    return { ...rest, memberCount: _count.subscriptions }
  }

  async deleteCommunity(adminId: string, communityId: string): Promise<void> {
    await assertSuperAdmin(this.db, adminId)

    const existing = await this.db.community.findUnique({ where: { id: communityId } })
    if (!existing || existing.deletedAt) throw new NotFoundError('Community not found')

    // Soft-delete the community and its posts; deactivate (don't delete) members'
    // accounts — a User can belong to other communities too, so only this
    // community's membership/subscription is revoked, not the User itself.
    const now = new Date()
    await this.db.$transaction([
      this.db.community.update({ where: { id: communityId }, data: { deletedAt: now } }),
      this.db.post.updateMany({ where: { communityId, deletedAt: null }, data: { deletedAt: now } }),
      this.db.subscription.updateMany({ where: { communityId, isActive: true }, data: { isActive: false } }),
      this.db.communityMember.deleteMany({ where: { communityId } }),
      this.db.communityAdmin.deleteMany({ where: { communityId } }),
    ])

    logger.info({ communityId }, 'admin.deleteCommunity: success')
  }

  async listPlans(communityId: string): Promise<PlanDTO[]> {
    const community = await this.db.community.findUnique({ where: { id: communityId } })
    if (!community || community.deletedAt) throw new NotFoundError('Community not found')

    const plans = await this.db.plan.findMany({
      where: { communityId, isActive: true },
      orderBy: { durationMonths: 'asc' },
    })
    return plans.map(this.toPlanDTO)
  }

  async createPlan(communityId: string, data: CreatePlanDTO, adminId: string): Promise<PlanDTO> {
    const community = await this.db.community.findUnique({ where: { id: communityId } })
    if (!community || community.deletedAt) throw new NotFoundError('Community not found')
    // "except from the free community there can be multiple plans" — the free
    // community (see Community.isFree's own doc comment) never has plans at all.
    if (community.isFree) {
      throw new BadRequestError('The free community cannot have plans')
    }

    const plan = await this.db.plan.create({
      data: {
        communityId,
        name: data.name,
        durationMonths: data.durationMonths,
        price: data.price,
        updatedBy: adminId,
      },
    })

    logger.info({ communityId, planId: plan.id }, 'admin.createPlan: success')
    return this.toPlanDTO(plan)
  }

  async updatePlan(communityId: string, planId: string, data: UpdatePlanDTO, adminId: string): Promise<PlanDTO> {
    const existing = await this.db.plan.findUnique({ where: { id: planId } })
    if (!existing || !existing.isActive || existing.communityId !== communityId) {
      throw new NotFoundError('Plan not found')
    }

    const plan = await this.db.plan.update({
      where: { id: planId },
      data: {
        name: data.name,
        durationMonths: data.durationMonths,
        price: data.price,
        updatedBy: adminId,
      },
    })

    logger.info({ communityId, planId }, 'admin.updatePlan: success')
    return this.toPlanDTO(plan)
  }

  async deletePlan(communityId: string, planId: string, adminId: string): Promise<void> {
    const existing = await this.db.plan.findUnique({ where: { id: planId } })
    if (!existing || !existing.isActive || existing.communityId !== communityId) {
      throw new NotFoundError('Plan not found')
    }

    // Soft delete — existing Subscriptions/PlanOrders keep their planId
    // (history), the plan just stops being offered/listed going forward.
    await this.db.plan.update({ where: { id: planId }, data: { isActive: false, updatedBy: adminId } })
    logger.info({ communityId, planId }, 'admin.deletePlan: success')
  }

  private toPlanDTO(plan: {
    id: string
    communityId: string
    name: string
    durationMonths: number
    price: Prisma.Decimal
    isActive: boolean
    createdAt: Date
    updatedAt: Date
    updatedBy: string | null
  }): PlanDTO {
    return {
      id: plan.id,
      communityId: plan.communityId,
      name: plan.name,
      durationMonths: plan.durationMonths,
      price: Number(plan.price),
      isActive: plan.isActive,
      createdAt: plan.createdAt.toISOString(),
      updatedAt: plan.updatedAt.toISOString(),
      updatedBy: plan.updatedBy,
    }
  }

  async listAdmins(requestingAdminId: string, filters: AdminListFilters): Promise<AdminListDTO> {
    await assertSuperAdmin(this.db, requestingAdminId)

    // Everything except `role`: the tab counts are taken over this set, so each tab's number is
    // exactly what clicking it would list.
    const base: Prisma.UserWhereInput = {
      role: 'admin',
      deletedAt: null,
      ...(filters.search
        ? {
            OR: [
              { name: { contains: escapeLike(filters.search), mode: 'insensitive' } },
              { email: { contains: escapeLike(filters.search), mode: 'insensitive' } },
            ],
          }
        : {}),
      // A super admin can manage every community, so a community filter keeps them in.
      ...(filters.communityId
        ? { AND: [{ OR: [{ isSuperAdmin: true }, { communityAccess: { some: { communityId: filters.communityId } } }] }] }
        : {}),
    }

    // Paging is opt-in so a caller that wants the whole team (the reassign pickers) still gets it.
    const paged = filters.page !== undefined || filters.pageSize !== undefined
    const page = filters.page ?? 1
    const pageSize = filters.pageSize ?? 10

    const [admins, superCount, scopedCount] = await Promise.all([
      this.db.user.findMany({
        where: { ...base, ...(filters.role === 'super' ? { isSuperAdmin: true } : filters.role === 'scoped' ? { isSuperAdmin: false } : {}) },
        select: {
          id: true,
          name: true,
          email: true,
          avatarUrl: true,
          isSuperAdmin: true,
          communityAccess: { select: { community: { select: { id: true, name: true, slug: true } } } },
        },
        // Two admins can share a name; the id keeps their order, and so the pages, stable.
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        ...(paged ? { skip: (page - 1) * pageSize, take: pageSize } : {}),
      }),
      this.db.user.count({ where: { ...base, isSuperAdmin: true } }),
      this.db.user.count({ where: { ...base, isSuperAdmin: false } }),
    ])

    // The tab counts already cover each role over the same search and community filter, so the total of the
    // current tab is one of them (or their sum) and needs no query of its own.
    const total = filters.role === 'super' ? superCount : filters.role === 'scoped' ? scopedCount : superCount + scopedCount

    return {
      total,
      page: paged ? page : 1,
      pageSize: paged ? pageSize : Math.max(1, total),
      totalPages: paged ? Math.ceil(total / pageSize) : 1,
      items: admins.map(a => ({
        id: a.id,
        name: a.name,
        email: a.email!, // admin accounts always have email — createAdmin requires it
        avatarUrl: a.avatarUrl,
        isSuperAdmin: a.isSuperAdmin,
        communityAccess: a.communityAccess.map(ca => ca.community),
      })),
      counts: { all: superCount + scopedCount, super: superCount, scoped: scopedCount },
    }
  }

  async grantCommunityAccess(requestingAdminId: string, targetAdminId: string, communityId: string): Promise<void> {
    await assertSuperAdmin(this.db, requestingAdminId)

    const target = await this.db.user.findUnique({ where: { id: targetAdminId } })
    if (!target || target.role !== 'admin' || target.deletedAt) throw new NotFoundError('Admin not found')

    const community = await this.db.community.findUnique({ where: { id: communityId, deletedAt: null } })
    if (!community) throw new NotFoundError('Community not found')

    await this.db.communityAdmin.upsert({
      where: { uq_community_admin: { communityId, adminId: targetAdminId } },
      create: { communityId, adminId: targetAdminId },
      update: {},
    })
    logger.info({ targetAdminId, communityId }, 'admin.grantCommunityAccess: success')
  }

  async revokeCommunityAccess(requestingAdminId: string, targetAdminId: string, communityId: string): Promise<void> {
    await assertSuperAdmin(this.db, requestingAdminId)
    await this.db.communityAdmin.deleteMany({ where: { adminId: targetAdminId, communityId } })
    logger.info({ targetAdminId, communityId }, 'admin.revokeCommunityAccess: success')
  }

  async createAdmin(requestingAdminId: string, data: CreateAdminDTO): Promise<AdminUserDTO> {
    await assertSuperAdmin(this.db, requestingAdminId)

    const phone = normalizePhone(data.phone)
    if (!phone) throw new BadRequestError('Invalid phone number')

    if (await this.db.user.findUnique({ where: { phone } })) {
      throw new ConflictError('Phone number already in use', 'PHONE_EXISTS')
    }
    if (await this.db.user.findUnique({ where: { email: data.email } })) {
      throw new ConflictError('Email address already in use', 'EMAIL_EXISTS')
    }

    const communities = await this.db.community.findMany({
      where: { id: { in: data.communityIds }, deletedAt: null },
      select: { id: true, name: true, slug: true },
    })
    if (communities.length !== data.communityIds.length) {
      throw new BadRequestError('One or more community IDs are invalid')
    }

    const passwordHash = await bcrypt.hash(data.password, 12)

    let created
    try {
      created = await this.db.$transaction(async tx => {
        const user = await tx.user.create({
          data: { phone, name: data.name, email: data.email, passwordHash, role: 'admin' },
        })
        await tx.communityAdmin.createMany({
          data: data.communityIds.map(cid => ({ adminId: user.id, communityId: cid })),
        })
        return user
      })
    } catch (err) {
      // Two requests passed the checks above together; the database's unique keys decide who wins.
      if ((err as { code?: string } | null)?.code === 'P2002') {
        const taken = JSON.stringify((err as { meta?: unknown }).meta ?? '')
        if (taken.includes('email')) throw new ConflictError('Email address already in use', 'EMAIL_EXISTS')
        throw new ConflictError('Phone number already in use', 'PHONE_EXISTS')
      }
      throw err
    }

    logger.info({ adminId: created.id }, 'admin.createAdmin: success')
    return {
      id: created.id,
      name: created.name,
      email: created.email!, // just created with data.email, a required string
      avatarUrl: created.avatarUrl,
      isSuperAdmin: false,
      communityAccess: communities,
    }
  }

  async updateAdminAccess(requestingAdminId: string, targetAdminId: string, data: UpdateAdminAccessDTO): Promise<AdminUserDTO> {
    await assertSuperAdmin(this.db, requestingAdminId)

    if (requestingAdminId === targetAdminId) {
      throw new ForbiddenError('Cannot modify your own community access')
    }

    const target = await this.db.user.findUnique({ where: { id: targetAdminId } })
    if (!target || target.role !== 'admin' || target.deletedAt) {
      throw new NotFoundError('Admin not found')
    }

    const communities = await this.db.community.findMany({
      where: { id: { in: data.communityIds }, deletedAt: null },
      select: { id: true, name: true, slug: true },
    })
    if (communities.length !== data.communityIds.length) {
      throw new BadRequestError('One or more community IDs are invalid')
    }

    await this.db.$transaction(async tx => {
      await tx.communityAdmin.deleteMany({ where: { adminId: targetAdminId } })
      await tx.communityAdmin.createMany({
        data: data.communityIds.map(cid => ({ adminId: targetAdminId, communityId: cid })),
      })
    })

    logger.info({ targetAdminId }, 'admin.updateAdminAccess: success')
    return {
      id: target.id,
      name: target.name,
      email: target.email!, // admin accounts always have email — createAdmin requires it
      avatarUrl: target.avatarUrl,
      isSuperAdmin: target.isSuperAdmin,
      communityAccess: communities,
    }
  }

  async deleteAdmin(requestingAdminId: string, targetAdminId: string): Promise<void> {
    await assertSuperAdmin(this.db, requestingAdminId)

    if (requestingAdminId === targetAdminId) {
      throw new ForbiddenError('Cannot delete your own admin account')
    }

    const target = await this.db.user.findUnique({ where: { id: targetAdminId } })
    if (!target || target.role !== 'admin' || target.deletedAt) {
      throw new NotFoundError('Admin not found')
    }

    await this.db.$transaction(async tx => {
      // Two super admins deleting each other at the same moment would each pass the checks above and leave nobody
      // able to manage admins. Serialise super-admin deletions and refuse the one that would remove the last.
      if (target.isSuperAdmin) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('delete-super-admin'))`
        const others = await tx.user.count({ where: { role: 'admin', isSuperAdmin: true, deletedAt: null, id: { not: targetAdminId } } })
        if (others === 0) throw new ConflictError('There must always be at least one super admin', 'LAST_SUPER_ADMIN')
      }
      await tx.user.update({ where: { id: targetAdminId }, data: { deletedAt: new Date() } })
    })
    logger.info({ targetAdminId }, 'admin.deleteAdmin: success')
  }

  async addMember(data: AddMemberDTO, adminId: string, accessibleCommunityIds: string[] | null): Promise<AddMemberResultDTO> {
    const phone = normalizePhone(data.phone)
    if (!phone) throw new BadRequestError('Invalid phone number')

    const community = await this.db.community.findUnique({ where: { id: data.communityId } })
    if (!community || community.deletedAt) throw new NotFoundError('Community not found')

    const existingUser = await this.db.user.findUnique({ where: { phone } })
    if (existingUser?.status === 'active') {
      throw new ConflictError('This phone number is already registered', 'PHONE_EXISTS')
    }
    // Suspended/deleted needs an explicit admin decision — see reviveAndAddMember() —
    // rather than silently reactivating whoever this phone used to belong to. (The
    // active case already threw above, so reaching here with an existingUser means
    // it's guaranteed to be one of those two.)
    if (existingUser) {
      // Only offer the revive prompt to an admin who could act on this member afterwards;
      // anyone else just learns the phone is taken, without another community's member name.
      if (!(await hasMemberAccess(this.db, accessibleCommunityIds, existingUser.id))) {
        throw new ConflictError('This phone number is already registered', 'PHONE_EXISTS')
      }
      throw new ConflictError(
        `This phone belongs to a ${existingUser.status} member (${existingUser.name}). Confirm to reactivate them.`,
        'MEMBER_REVIVE_REQUIRED',
      )
    }
    // Email is optional at add-time — only a real, provided address can conflict.
    if (data.email) {
      const emailOwner = await this.db.user.findUnique({ where: { email: data.email } })
      if (emailOwner && emailOwner.phone !== phone) {
        throw new ConflictError('This email address is already registered', 'EMAIL_EXISTS')
      }
    }

    const terms = subscriptionTerms(community, data)

    const result = await this.db.$transaction(async tx => {
      // Create User without password — user will set it when they register
      const user = await tx.user.create({
        data: { phone, name: data.name, email: data.email ?? null },
      })
      const ap = await tx.approvedPhone.create({
        data: { phone, name: data.name, email: data.email ?? null, addedBy: adminId },
      })
      // Every member gets free-tier access in addition to whatever paid
      // community the admin is granting here — same as a self-registered
      // account (see mobile-auth.service.ts#finalizeRegistration).
      await ensureFreeSubscription(tx, user.id)
      await tx.subscription.create({
        data: {
          userId: user.id,
          communityId: data.communityId,
          payment: terms.payment,
          paidOn: terms.paidOn,
          validUntil: terms.validUntil,
        },
      })
      return { approvedPhoneId: ap.id }
    })

    logger.info({ phone, adminId }, 'admin.addMember: created')

    // No email on file yet — nothing to send to; the member gets a welcome email
    // once they self-register with a real address.
    // The welcome email states when access ends, so it is only sent for a community that has an expiry.
    if (data.email && terms.validUntil) {
      try {
        await notificationsQueue.add(
          WELCOME_EMAIL_JOB,
          { toEmail: data.email, name: data.name, phone, communityName: community.name, validTill: terms.validUntil.toISOString() },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, phone }, 'admin.addMember: failed to enqueue welcome email job')
      }
    }
    // The community's welcome kit (nothing is sent if it has none), whether or not the community has an expiry.
    if (data.email) {
      await enqueueWelcomeKitEmail({
        toEmail: data.email,
        name: data.name,
        communityId: data.communityId,
        ...(terms.validUntil ? { validTill: terms.validUntil.toISOString() } : {}),
      })
    }

    return {
      approvedPhoneId: result.approvedPhoneId,
      phone,
      name: data.name,
      email: data.email ?? null,
      communityId: data.communityId,
      validUntil: terms.validUntil ? terms.validUntil.toISOString().split('T')[0]! : null,
    }
  }

  // The only place addMember()'s MEMBER_REVIVE_REQUIRED conflict can actually be
  // resolved — called separately once the admin has explicitly confirmed they want
  // to reactivate a specific suspended/deleted phone, rather than addMember() doing
  // it silently. Takes the exact same input as addMember() since it's the same form
  // resubmitted after the admin clicks "confirm" on that prompt.
  async reviveAndAddMember(
    data: AddMemberDTO,
    adminId: string,
    accessibleCommunityIds: string[] | null,
  ): Promise<AddMemberResultDTO> {
    const phone = normalizePhone(data.phone)
    if (!phone) throw new BadRequestError('Invalid phone number')

    const community = await this.db.community.findUnique({ where: { id: data.communityId } })
    if (!community || community.deletedAt) throw new NotFoundError('Community not found')

    const existingUser = await this.db.user.findUnique({ where: { phone } })
    if (!existingUser) {
      throw new NotFoundError('No existing member found for this phone number to revive')
    }
    if (existingUser.status === 'active') {
      throw new ConflictError('This member is already active — use the regular add-member flow instead', 'PHONE_EXISTS')
    }
    await assertMemberAccess(this.db, accessibleCommunityIds, existingUser.id)
    await assertNotBlocked(this.db, existingUser.id, data.communityId)
    if (data.email) {
      const emailOwner = await this.db.user.findUnique({ where: { email: data.email } })
      if (emailOwner && emailOwner.phone !== phone) {
        throw new ConflictError('This email address is already registered', 'EMAIL_EXISTS')
      }
    }

    const terms = subscriptionTerms(community, data)

    const result = await this.db.$transaction(async tx => {
      const revived = await this.reviveMember(tx, existingUser, phone, data.name, data.email ?? null, adminId)
      await ensureFreeSubscription(tx, revived.userId)
      await tx.subscription.create({
        data: {
          userId: revived.userId,
          communityId: data.communityId,
          payment: terms.payment,
          paidOn: terms.paidOn,
          validUntil: terms.validUntil,
        },
      })
      return { approvedPhoneId: revived.approvedPhoneId, wasAlreadyRegistered: revived.wasAlreadyRegistered }
    })

    logger.info({ phone, adminId, previousStatus: existingUser.status }, 'admin.reviveAndAddMember: revived')

    // A returning member is told they are reinstated; a new one gets the welcome email, which needs an expiry date.
    const reviveJobData = result.wasAlreadyRegistered
      ? { toEmail: data.email ?? '', name: data.name }
      : terms.validUntil
        ? { toEmail: data.email ?? '', name: data.name, phone, communityName: community.name, validTill: terms.validUntil.toISOString() }
        : null
    if (data.email && reviveJobData) {
      try {
        await notificationsQueue.add(
          result.wasAlreadyRegistered ? MEMBER_REINSTATED_EMAIL_JOB : WELCOME_EMAIL_JOB,
          reviveJobData,
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, phone }, 'admin.reviveAndAddMember: failed to enqueue revive email job')
      }
    }
    // They joined a community either way, so they get its welcome kit too (nothing is sent if it has none).
    if (data.email) {
      await enqueueWelcomeKitEmail({
        toEmail: data.email,
        name: data.name,
        communityId: data.communityId,
        ...(terms.validUntil ? { validTill: terms.validUntil.toISOString() } : {}),
      })
    }

    return {
      approvedPhoneId: result.approvedPhoneId,
      phone,
      name: data.name,
      email: data.email ?? null,
      communityId: data.communityId,
      validUntil: terms.validUntil ? terms.validUntil.toISOString().split('T')[0]! : null,
    }
  }

  async extendSubscription(
    subscriptionId: string,
    data: ExtendSubscriptionDTO,
    accessibleCommunityIds: string[] | null,
  ): Promise<ExtendSubscriptionResultDTO> {
    const current = await this.db.subscription.findUnique({
      where: { id: subscriptionId },
      include: { user: { select: { name: true, email: true } }, community: { select: { name: true, isFree: true } } },
    })
    if (!current) throw new NotFoundError('Subscription not found')
    if (current.community.isFree) throw new BadRequestError('The free community has no expiry to extend', 'FREE_COMMUNITY')
    assertCommunityAccessFromToken(accessibleCommunityIds, current.communityId)
    const owner = await this.db.user.findUnique({ where: { id: current.userId }, select: { status: true, role: true } })
    if (!owner || owner.role === 'admin') throw new NotFoundError('Subscription not found')
    if (owner.status === 'deleted') throw new ConflictError('This member was deleted. Reactivate them before extending their plan.', 'MEMBER_DELETED')
    await assertNotBlocked(this.db, current.userId, current.communityId)

    const paidOn = data.paidOn ? new Date(data.paidOn) : new Date()
    const validUntil = new Date(data.validUntil)
    if (validUntil <= paidOn) {
      throw new BadRequestError('Valid until date must be after the paid-on date')
    }
    // An explicit Paid on cannot be in the future, and the new end date must be after today.
    const datesProblem = subscriptionDatesProblem(data.paidOn ? paidOn : null, validUntil)
    if (datesProblem) throw new BadRequestError(datesProblem)

    const created = await this.db.$transaction(async tx => {
      // Two admins extending at the same moment must not leave two active rows: take a per-(member, community)
      // lock, then retire every active period before the new one is written. The later request wins.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`subscription:${current.userId}:${current.communityId}`}))`
      // The end date of the plan that is running right now. A new date earlier than it would take time away from the member.
      const today = new Date()
      today.setHours(0, 0, 0, 0)
      const running = await tx.subscription.findMany({
        where: { userId: current.userId, communityId: current.communityId, isActive: true, ...notExpired(today) },
        select: { validUntil: true },
      })
      const previousEnd = running.reduce<Date | null>((latest, r) => (r.validUntil && (!latest || r.validUntil > latest) ? r.validUntil : latest), null)
      if (isReduction(previousEnd, validUntil, today)) {
        throw new BadRequestError(
          `This plan runs until ${isoDay(previousEnd)}. The end date can only be moved later, not to ${isoDay(validUntil)}.`,
          'PLAN_REDUCTION_NOT_ALLOWED',
        )
      }
      // Keep the old period as history — only the newest row is the active subscription
      await tx.subscription.updateMany({ where: { userId: current.userId, communityId: current.communityId, isActive: true }, data: { isActive: false } })
      const sub = await tx.subscription.create({
        data: {
          userId: current.userId,
          communityId: current.communityId,
          payment: data.payment,
          paidOn,
          validUntil,
          isActive: true,
          createdAt: paidOn,
        },
      })
      await tx.notification.create({
        data: {
          communityId: current.communityId,
          userId: current.userId,
          type: NotificationType.SubscriptionExtended,
          sourceId: sub.id,
          pushPending: true,
          title: 'Access extended',
          message: `You're active until ${formatEmailDate(validUntil)}.`,
          data: subscriptionRouting(current.communityId, 'extended'),
        },
      })
      // No ApprovedPhone write needed anymore: "expired" was never really a fact
      // about ApprovedPhone, and isn't stored there at all now (see
      // AdminService#deriveMemberStatus) — the admin dashboard will show this
      // member as 'registered' again the instant this new subscription's
      // validUntil/isActive make it current, purely from reading Subscription.
      return sub
    })

    logger.info(
      { previousSubscriptionId: current.id, newSubscriptionId: created.id, userId: current.userId },
      'admin.extendSubscription: extended',
    )

    if (current.user.email) {
      try {
        await notificationsQueue.add(
          SUBSCRIPTION_EXTENDED_EMAIL_JOB,
          {
            toEmail: current.user.email,
            name: current.user.name,
            communityName: current.community.name,
            validTill: validUntil.toISOString(),
            amount: Number(created.payment),
            paidOn: (created.paidOn ?? paidOn).toISOString(),
          },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, subscriptionId: created.id }, 'admin.extendSubscription: failed to enqueue subscription-extended email job')
      }
    }

    {
      try {
        await redis.publish(
          NOTIFICATIONS_PUBSUB_CHANNEL,
          JSON.stringify({
            userId: current.userId,
            type: NotificationType.SubscriptionExtended,
            communityId: current.communityId,
            message: `You're active until ${formatEmailDate(validUntil)}.`,
            sourceId: created.id,
          } satisfies LiveNotificationEvent),
        )
      } catch (err) {
        logger.error({ err, subscriptionId: created.id }, 'admin.extendSubscription: failed to publish live notification')
      }
    }

    {
      await queuePushFor(this.db, { userId: current.userId, type: NotificationType.SubscriptionExtended, sourceId: created.id }, {
        userIds: [current.userId],
        title: 'Access extended',
        body: `You're active until ${formatEmailDate(validUntil)}.`,
        data: subscriptionRouting(current.communityId, 'extended'),
      })
    }

    return {
      id: created.id,
      userId: created.userId,
      communityId: created.communityId,
      payment: Number(created.payment),
      paidOn: created.paidOn ? created.paidOn.toISOString().split('T')[0]! : null,
      validUntil: validUntil.toISOString().split('T')[0]!,
      isActive: created.isActive,
    }
  }

  /**
   * Adds the paid subscription a sheet row asks for. The free community gets none here: every branch has already called
   * ensureFreeSubscription, so a second row would duplicate it.
   */
  private async createImportedSubscription(
    db: PrismaClient | Prisma.TransactionClient,
    userId: string,
    communityId: string,
    terms: ImportTerms,
  ): Promise<void> {
    if (!terms.validUntil) return
    await db.subscription.create({ data: { userId, communityId, payment: terms.payment, paidOn: terms.paidOn, validUntil: terms.validUntil } })
  }

  async deleteMember(userId: string, accessibleCommunityIds: string[] | null): Promise<DeleteMemberResultDTO> {
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user) throw new NotFoundError('Member not found')
    if (user.role === 'admin') {
      throw new ForbiddenError('Admin accounts cannot be deactivated from this endpoint')
    }
    await assertMemberAccess(this.db, accessibleCommunityIds, user.id)

    // Linked only by phone (no formal relation) — same lookup pattern used throughout this
    // file. Nullable: a self-registered member has no ApprovedPhone row, which is the normal
    // case now under userId-primary addressing, not an error to defend against.
    const ap = await this.db.approvedPhone.findUnique({ where: { phone: user.phone } })

    await this.db.$transaction(async tx => {
      // ApprovedPhone itself is untouched — its status only ever tracks
      // pending/registered (has this phone been claimed), not account standing.
      // "Deleted" is entirely a User.status concern now.
      await tx.user.update({ where: { id: user.id }, data: { status: 'deleted' } })
      // All historical + current subscription rows for this user, not just the active one
      await tx.subscription.updateMany({ where: { userId: user.id }, data: { isActive: false } })
    })

    logger.info({ userId: user.id, approvedPhoneId: ap?.id ?? null, phone: user.phone }, 'admin.deleteMember: deactivated')
    return { userId: user.id, approvedPhoneId: ap?.id ?? null, phone: user.phone, isActive: false }
  }

  async bulkDeleteMembers(userIds: string[], accessibleCommunityIds: string[] | null): Promise<BulkDeleteMembersResultDTO> {
    const errors: { userId: string; reason: string }[] = []
    let succeeded = 0

    for (const id of userIds) {
      try {
        await this.deleteMember(id, accessibleCommunityIds)
        succeeded++
      } catch (err) {
        const reason = err instanceof Error ? err.message : 'Unknown error'
        errors.push({ userId: id, reason })
      }
    }

    logger.info(
      { total: userIds.length, succeeded, failed: errors.length },
      'admin.bulkDeleteMembers: complete',
    )
    return { total: userIds.length, succeeded, failed: errors.length, errors }
  }

  async suspendMember(
    userId: string,
    reason: string,
    accessibleCommunityIds: string[] | null,
  ): Promise<SuspendMemberResultDTO> {
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user) throw new NotFoundError('Member not found')
    if (user.role === 'admin') throw new ForbiddenError('Admin accounts cannot be suspended')
    await assertMemberAccess(this.db, accessibleCommunityIds, user.id)
    if (user.status === 'deleted') throw new ConflictError('This member was already deleted, not suspended')

    const ap = await this.db.approvedPhone.findUnique({ where: { phone: user.phone } })

    // ApprovedPhone is untouched — suspension is purely a User.status concern now,
    // same reasoning as deleteMember.
    const updated = await this.db.user.update({
      where: { id: user.id },
      data: { status: 'suspended', suspensionReason: reason },
    })

    logger.info({ userId: user.id, approvedPhoneId: ap?.id ?? null }, 'admin.suspendMember: suspended')

    if (user.email) {
      try {
        await notificationsQueue.add(
          MEMBER_SUSPENDED_EMAIL_JOB,
          { toEmail: user.email, name: user.name, reason },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, userId }, 'admin.suspendMember: failed to enqueue suspension email job')
      }
    }

    return {
      userId: updated.id,
      approvedPhoneId: ap?.id ?? null,
      isActive: updated.status === 'active',
      suspensionReason: updated.suspensionReason!,
    }
  }

  /**
   * Blocks a member from ONE community. Their account stays active and every other community keeps working; only
   * this community's access is switched off, by deactivating their active subscriptions here (isActive is the gate
   * every access check reads). Which rows were switched off is stored on the block so unblocking restores exactly
   * those. Needs access to the community, not to the member's other communities.
   */
  async blockMemberInCommunity(
    userId: string,
    communityId: string,
    reason: string,
    adminId: string,
    accessibleCommunityIds: string[] | null,
  ): Promise<CommunityBlockResultDTO> {
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user || user.role === 'admin') throw new NotFoundError('Member not found')
    assertCommunityAccessFromToken(accessibleCommunityIds, communityId)
    const community = await this.db.community.findUnique({ where: { id: communityId }, select: { name: true, deletedAt: true, isFree: true } })
    if (!community || community.deletedAt) throw new NotFoundError('Community not found')
    // The free community comes with every account. It goes only when the whole account is suspended.
    if (community.isFree) {
      throw new BadRequestError('The free community cannot be suspended on its own. Suspend the whole account instead.', 'FREE_COMMUNITY')
    }
    if (user.status === 'deleted') throw new ConflictError('This member was deleted — there is nothing to block', 'MEMBER_DELETED')

    const hasRow = await this.db.subscription.findFirst({ where: { userId, communityId }, select: { id: true } })
    if (!hasRow) throw new NotFoundError('This member is not in this community')

    const block = await this.db.$transaction(async tx => {
      // Two admins blocking at the same moment must not both pass the "not blocked yet" check.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`community-block:${userId}:${communityId}`}))`
      if (await findCommunityBlock(tx, userId, communityId)) {
        throw new ConflictError('This member is already suspended from this community', 'ALREADY_BLOCKED')
      }

      const active = await tx.subscription.findMany({ where: { userId, communityId, isActive: true }, select: { id: true } })
      const created = await tx.communityBlock.create({
        data: { userId, communityId, reason, blockedBy: adminId, suspendedSubscriptionIds: active.map(a => a.id) },
      })
      await tx.subscription.updateMany({ where: { id: { in: active.map(a => a.id) } }, data: { isActive: false } })
      await recomputeActiveSubCount(tx, communityId)

      // The mobile session caches the member's community ids; drop this one so lists built from it stop showing it.
      const session = await tx.mobileSession.findUnique({ where: { userId }, select: { communityIds: true, selectedCommunityId: true } })
      if (session) {
        await tx.mobileSession.update({
          where: { userId },
          data: {
            communityIds: session.communityIds.filter(id => id !== communityId),
            ...(session.selectedCommunityId === communityId ? { selectedCommunityId: null } : {}),
          },
        })
      }
      return created
    })

    logger.info({ userId, communityId, adminId }, 'admin.blockMemberInCommunity: blocked')

    if (user.email) {
      try {
        await notificationsQueue.add(
          COMMUNITY_BLOCKED_EMAIL_JOB,
          { toEmail: user.email, name: user.name, communityName: community.name, reason },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, userId, communityId }, 'admin.blockMemberInCommunity: failed to enqueue blocked email job')
      }
    }

    return { userId, communityId, blocked: true, reason: block.reason, blockedAt: block.createdAt.toISOString() }
  }

  /** Lifts a community block and gives back the access it took away (rows that have not expired in the meantime). */
  async unblockMemberInCommunity(
    userId: string,
    communityId: string,
    accessibleCommunityIds: string[] | null,
  ): Promise<CommunityBlockResultDTO> {
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user || user.role === 'admin') throw new NotFoundError('Member not found')
    assertCommunityAccessFromToken(accessibleCommunityIds, communityId)
    const community = await this.db.community.findUnique({ where: { id: communityId }, select: { name: true } })

    const today = new Date()
    today.setHours(0, 0, 0, 0)

    await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`community-block:${userId}:${communityId}`}))`
      const block = await findCommunityBlock(tx, userId, communityId)
      if (!block) throw new ConflictError('This member is not suspended from this community', 'NOT_BLOCKED')

      await tx.subscription.updateMany({
        where: {
          id: { in: block.suspendedSubscriptionIds },
          userId,
          communityId,
          ...notExpired(today),
        },
        data: { isActive: true },
      })
      await tx.communityBlock.delete({ where: { id: block.id } })
      await recomputeActiveSubCount(tx, communityId)

      const session = await tx.mobileSession.findUnique({ where: { userId }, select: { communityIds: true } })
      if (session && !session.communityIds.includes(communityId)) {
        await tx.mobileSession.update({ where: { userId }, data: { communityIds: [...session.communityIds, communityId] } })
      }
    })

    logger.info({ userId, communityId }, 'admin.unblockMemberInCommunity: unblocked')

    if (user.email) {
      try {
        await notificationsQueue.add(
          COMMUNITY_UNBLOCKED_EMAIL_JOB,
          { toEmail: user.email, name: user.name, communityName: community?.name ?? '' },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, userId, communityId }, 'admin.unblockMemberInCommunity: failed to enqueue unblocked email job')
      }
    }

    return { userId, communityId, blocked: false, reason: null, blockedAt: null }
  }

  async revokeSuspension(userId: string, accessibleCommunityIds: string[] | null): Promise<RevokeSuspensionResultDTO> {
    // New guard vs. before — see this plan's §1: reachable by any userId now, not just
    // ones that happened to match an ApprovedPhone, so an admin account must be excluded
    // explicitly rather than by accident.
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user || user.role === 'admin') throw new NotFoundError('Member not found')
    await assertMemberAccess(this.db, accessibleCommunityIds, user.id)
    if (user.status === 'deleted') throw new ConflictError('This member was deleted, not suspended — cannot revoke')

    const ap = await this.db.approvedPhone.findUnique({ where: { phone: user.phone } })

    // Reinstating is just "back to active" — no need to also figure out
    // pending/registered/expired here anymore (that used to require
    // computeMemberStatus): whether their subscription happens to be lapsed
    // is a completely separate, independently-tracked fact (Subscription.isActive/
    // validUntil), not something User.status or ApprovedPhone.status conflates
    // suspension with. ApprovedPhone itself is untouched.
    const updated = await this.db.user.update({
      where: { id: user.id },
      data: { status: 'active', suspensionReason: null },
    })

    logger.info({ userId: user.id, approvedPhoneId: ap?.id ?? null }, 'admin.revokeSuspension: revoked')

    if (user.email) {
      try {
        await notificationsQueue.add(
          MEMBER_REINSTATED_EMAIL_JOB,
          { toEmail: user.email, name: user.name },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, userId }, 'admin.revokeSuspension: failed to enqueue reinstated email job')
      }
    }

    return { userId: updated.id, approvedPhoneId: ap?.id ?? null, isActive: updated.status === 'active' }
  }

  async listMembers(filters: MemberListFilters): Promise<MemberListDTO> {
    const { page, pageSize, ...whereFilters } = filters
    const { userWhere, currentSubIds, preferSub } = await this.buildMemberWhere(whereFilters)
    const { members, total } = await this.queryMembers(userWhere, currentSubIds, preferSub, whereFilters, { skip: (page - 1) * pageSize, take: pageSize })
    return { members, total, page, pageSize, totalPages: Math.ceil(total / pageSize) }
  }

  /**
   * The Members page cards in one call. Built from the same filters as the list, so each number is exactly the `total`
   * the list would return for it (the free community included, a scoped admin limited to their communities).
   * The "current subscription" lookup is the heavy part and is shared by all three, and nothing but counts is read.
   */
  async getMemberStats(scope: { communityIds?: string[] }): Promise<MemberStatsDTO> {
    const currentSubIds = await this.getCurrentSubscriptionIds()
    const count = async (filters: MemberExportFilters): Promise<number> => {
      const { userWhere } = await this.buildMemberWhere({ ...scope, ...filters }, currentSubIds)
      return this.db.user.count({ where: userWhere })
    }
    const [total, registered, pending] = await Promise.all([
      count({}),
      count({ registrationStatus: 'registered' }),
      count({ registrationStatus: 'pending' }),
    ])
    return { total, registered, pending }
  }

  async exportMembersXlsx(filters: MemberExportFilters): Promise<Buffer> {
    const { userWhere, currentSubIds, preferSub } = await this.buildMemberWhere(filters)
    const { members } = await this.queryMembers(userWhere, currentSubIds, preferSub, filters)
    return membersToXlsx(members)
  }

  // Shared by listMembers (paginated) and exportMembersXlsx (unpaginated — omit `pagination`
  // to fetch every matching row). When unpaginated, `total` is just `members.length` — no
  // separate count() query needed since the fetched rows already are the full result set.
  // Driving table is User (was ApprovedPhone) — see this plan's "Key architectural finding":
  // Subscription.userId is a real Prisma relation, ApprovedPhone.subscriptions never was
  // (and no longer exists at all, post schema change), and User-primary is what actually
  // makes self-registered members show up here in the first place.
  private async queryMembers(
    userWhere: Record<string, unknown>,
    currentSubIds: string[],
    // The subscription the filters are about; it heads each member's list so the row shows the plan that matched.
    preferSub: ((s: SubscriptionForOrder) => boolean) | null,
    // Which community blocks make a member "Suspended" (the picked community, else the admin's, else any).
    blockScope: BlockScope,
    pagination?: { skip: number; take: number },
  ): Promise<{ members: MemberItemDTO[]; total: number }> {
    const [total, rows] = await Promise.all([
      pagination ? this.db.user.count({ where: userWhere }) : Promise.resolve(null),
      this.db.user.findMany({
        where: userWhere,
        // Name, ascending — was createdAt desc. Now a mixed admin-added +
        // self-registered list, so alphabetical is the more useful default.
        // Sorts on User.name specifically (see the ap?.name ?? u.name display
        // precedence note below) — this has to be a plain column the DB can
        // ORDER BY directly, not the resolved display name, since LIMIT/OFFSET
        // pagination requires the sort to happen in SQL.
        orderBy: { name: 'asc' },
        ...pagination,
        include: {
          subscriptions: {
            where: { id: { in: currentSubIds } },
            include: { community: { select: { id: true, name: true, isFree: true } } },
            orderBy: { createdAt: 'desc' },
          },
        },
      }),
    ])

    // Batch-fetch matching ApprovedPhone rows (nullable per user — self-registered
    // members have none) — same phone-matching idiom used throughout this file,
    // since User and ApprovedPhone have no formal relation.
    const approvedPhones = await this.db.approvedPhone.findMany({
      where: { phone: { in: rows.map(u => u.phone) } },
    })
    const apByPhone = new Map(approvedPhones.map(a => [a.phone, a]))

    const { blocks, blockedByUser } = await this.loadBlocksByUser(rows.map(u => u.id))

    const today = new Date()
    today.setHours(0, 0, 0, 0)

    const members: MemberItemDTO[] = rows.map(u => {
      const ap = apByPhone.get(u.phone) ?? null
      const blockedIds = blockedByUser.get(u.id) ?? []
      const isBlocked = (s: SubscriptionForOrder): boolean => blockedIds.includes(s.communityId) && inBlockScope(blockScope, s.communityId)
      // Newest first, except that the subscription the filters matched leads, and then the ones the member is
      // suspended from (so a suspended member's list starts with the community they are blocked in). The sort is
      // stable, so the rest keep their newest-first order.
      const rank = (s: SubscriptionForOrder): number => (preferSub?.(s) ? 2 : 0) + (isBlocked(s) ? 1 : 0)
      const allSubs = [...u.subscriptions].sort((a, b) => rank(b) - rank(a))
      const sub = allSubs[0] ?? null
      const hasActiveSubscription = hasRunningPaidSubscription(allSubs, today)

      return {
        id: u.id,
        approvedPhoneId: ap?.id ?? null,
        source: ap ? 'admin' : 'self',
        // IMPORTANT: keep this precedence — do not switch to User fields as source of truth.
        // importUsers's overwrite-strategy deliberately updates ApprovedPhone.name/email on
        // every re-import but only touches User.name/email pre-registration, so ApprovedPhone
        // is the deliberate "admin's view of record" and can genuinely diverge from User
        // post-registration.
        name: ap?.name ?? u.name,
        phone: ap?.phone ?? u.phone,
        email: ap?.email ?? u.email,
        avatarUrl: u.avatarUrl,
        accountStatus: u.status,
        status: displayStatusOf(u, blockedIds, blockScope),
        registrationStatus: signUpStatus(u.passwordHash, ap),
        hasActiveSubscription,
        hasPaidSubscription: hasPaidSubscription(allSubs),
        createdAt: u.createdAt.toISOString(),
        suspensionReason: u.status === 'suspended' ? (u.suspensionReason ?? null) : null,
        subscription: sub ? this.buildSubDTO(sub, blocks.get(`${u.id}:${sub.communityId}`) ?? null) : null,
        allSubscriptions: allSubs.map(s => this.buildSubDTO(s, blocks.get(`${u.id}:${s.communityId}`) ?? null)),
      }
    })

    return { members, total: total ?? members.length }
  }

  // Brings a suspended/deleted member back to active. Branches on whether they'd
  // already completed registration before (a real password already set) —
  // "revive" must not force a re-registration flow on someone who already has
  // working credentials:
  //   - Already registered: passwordHash is left untouched entirely (not
  //     reset), ApprovedPhone.status becomes 'registered'. They log back in
  //     with the exact same phone/email + password they had before.
  //   - Never registered (admin added them, but they never got as far as
  //     setting a password before being suspended/deleted): unchanged from
  //     before — ApprovedPhone.status becomes 'pending', nothing to preserve.
  // `approvedPhone.upsert` (not `.update`) because a self-registered-then-
  // suspended/deleted user has no ApprovedPhone row at all to update — the
  // exact same "no row exists yet" case a brand-new admin-added phone hits,
  // just reached via a different path. `name`/`email` for the `create` branch
  // come from this function's own parameters — every call site already looked
  // up `existingUser` and has fresh name/email in hand before calling this;
  // no separate Users-table lookup is needed here (see the caller sites).
  private async reviveMember(
    tx: Prisma.TransactionClient,
    existingUser: { id: string; passwordHash: string | null },
    phone: string,
    name: string,
    email: string | null,
    adminId: string,
  ): Promise<{ userId: string; approvedPhoneId: string; wasAlreadyRegistered: boolean }> {
    const wasAlreadyRegistered = existingUser.passwordHash !== null

    await tx.user.update({
      where: { id: existingUser.id },
      // No passwordHash field here at all — see the comment above for why
      // wiping it (the old behavior) was the actual bug.
      data: { name, email, status: 'active', suspensionReason: null },
    })
    const registrationStatus = wasAlreadyRegistered ? 'registered' : 'pending'
    const ap = await tx.approvedPhone.upsert({
      where: { phone },
      create: { phone, name, email, status: registrationStatus, addedBy: adminId },
      update: { name, email, status: registrationStatus, addedBy: adminId },
    })
    return { userId: existingUser.id, approvedPhoneId: ap.id, wasAlreadyRegistered }
  }

  private async buildMemberWhere(
    filters: MemberExportFilters,
    // Pass the ids when several wheres are built together, so the table is scanned once.
    knownCurrentSubIds?: string[],
  ): Promise<{ userWhere: Record<string, unknown>; currentSubIds: string[]; preferSub: ((s: SubscriptionForOrder) => boolean) | null }> {
    const {
      communityId, communityIds, status, accountStatus, registrationStatus, hasActiveSubscription, source,
      validFrom, validTo, paidFrom, paidTo, expiringIn7Days, search,
    } = filters
    const today = new Date()
    today.setHours(0, 0, 0, 0)

    // Build subscription sub-filter — a member can have multiple historical (renewed)
    // subscription rows per community, so only the current one should count here.
    // "Current" = most recently created row per (member, community), not isActive:true —
    // see getCurrentSubscriptionIds for why. hasSubFilter tracks whether a subscription-level
    // filter is actually requested — a deactivated member has zero current subscriptions in
    // scope, and `some` on an always-present id-in-list would otherwise exclude them entirely
    // from queries that don't ask for one of these filters.
    const currentSubIds = knownCurrentSubIds ?? (await this.getCurrentSubscriptionIds())
    const subWhere: Record<string, unknown> = { id: { in: currentSubIds } }
    let hasSubFilter = false
    // hasActiveSubscription: false needs "no CURRENT subscription is still valid" — the
    // negation of every other subscription-shaped filter here, which all mean "at least
    // one CURRENT subscription matches." Prisma expresses that as `none` instead of `some`
    // on the same relation filter.
    let subscriptionMode: 'some' | 'none' = 'some'
    if (communityId) { subWhere['communityId'] = communityId; hasSubFilter = true }
    else if (communityIds) { subWhere['communityId'] = { in: communityIds }; hasSubFilter = true }
    if (validFrom || validTo) {
      subWhere['validUntil'] = {
        ...(validFrom ? { gte: new Date(validFrom) } : {}),
        ...(validTo ? { lte: new Date(validTo) } : {}),
      }
      hasSubFilter = true
    }
    if (paidFrom || paidTo) {
      subWhere['paidOn'] = {
        ...(paidFrom ? { gte: new Date(paidFrom) } : {}),
        ...(paidTo ? { lte: new Date(paidTo) } : {}),
      }
      hasSubFilter = true
    }
    if (expiringIn7Days) {
      const windowEnd = new Date(today)
      windowEnd.setDate(today.getDate() + 7)
      subWhere['isActive'] = true
      subWhere['validUntil'] = { ...((subWhere['validUntil'] as object) ?? {}), gte: today, lte: windowEnd }
      hasSubFilter = true
    }
    if (hasActiveSubscription !== undefined) {
      subWhere['isActive'] = true
      subWhere['OR'] = notExpired(today).OR
      // Every member is in the free community, which never expires: it would make everyone "active" and nobody
      // "expired". So it is ignored here, unless the admin picked a community, in which case that one is checked.
      if (!communityId) subWhere['community'] = { isFree: false }
      hasSubFilter = true
      subscriptionMode = hasActiveSubscription ? 'some' : 'none'
    }
    // "Expired" means a paid plan that ran out. A member with only the free community never had one, so they are in
    // neither "Active subscription" nor "Expired" (unless the admin picked a community, which is checked on its own).
    const mustHavePaidPlan = hasActiveSubscription === false && !communityId

    // Build a phone-based AND-list of conditions (registrationStatus/source are
    // ApprovedPhone-level facts, resolved to phone sets here since User is the
    // driving table now), plus `search`'s own OR group.
    const andClauses: Record<string, unknown>[] = []
    if (search) {
      andClauses.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search } },
        ],
      })
    }
    // "Signed up" means the member has set a password in the app. That is what decides it, not the admin-side phone
    // record, so every member is exactly one of registered or pending. (A password is only ever written when someone
    // finishes sign-up in the app, whether they found the app themselves or an admin added their phone first.)
    if (registrationStatus === 'pending') {
      andClauses.push({ passwordHash: null })
    } else if (registrationStatus === 'registered') {
      andClauses.push({ passwordHash: { not: null } })
    }
    // The Status filter. A member counts as suspended when the whole account is, or when an admin blocked them in the
    // picked community (or, with none picked, in any community the admin can see). Active and pending leave those out,
    // so every member has exactly one status. See MemberDisplayStatus.
    if (status) {
      const blocked = { communityBlocks: { some: communityId ? { communityId } : communityIds ? { communityId: { in: communityIds } } : {} } }
      if (status === 'deleted') andClauses.push({ status: 'deleted' })
      else if (status === 'suspended') andClauses.push({ OR: [{ status: 'suspended' }, blocked] })
      else andClauses.push({ status: 'active' }, { passwordHash: status === 'pending' ? null : { not: null } }, { NOT: blocked })
    }
    if (mustHavePaidPlan) {
      andClauses.push({ subscriptions: { some: { id: { in: currentSubIds }, community: { isFree: false } } } })
    }
    if (source) {
      // Applied independently of (not else-if'd with) registrationStatus above, so an
      // internally-contradictory combination (e.g. registrationStatus=pending AND
      // source=self — impossible by construction) correctly ANDs down to an empty
      // result instead of one filter silently winning over the other.
      const approvedPhones = await this.db.approvedPhone.findMany({ select: { phone: true } })
      const approvedPhoneSet = approvedPhones.map(a => a.phone)
      andClauses.push({ phone: source === 'admin' ? { in: approvedPhoneSet } : { notIn: approvedPhoneSet } })
    }

    const userWhere: Record<string, unknown> = { role: 'member', deletedAt: null }
    // Deleted members are out of the roster, the cards and the export unless asked for by name.
    userWhere['status'] = accountStatus ?? (status === 'deleted' ? 'deleted' : { not: 'deleted' })
    if (hasSubFilter) userWhere['subscriptions'] = { [subscriptionMode]: subWhere }
    if (andClauses.length > 0) userWhere['AND'] = andClauses

    return { userWhere, currentSubIds, preferSub: subscriptionPreference(filters, today) }
  }

  // "Current" subscription per community = most recently created row, not
  // isActive:true — expireLapsedSubscriptions (subscription-lifecycle.ts) now
  // flips isActive false on natural expiry too, on top of the pre-existing
  // renewal/revoke cases, so isActive alone no longer identifies "the row
  // admin should see" for a member+community. A superseding renewal is always
  // created after the row it replaces, so ordering by createdAt already
  // excludes superseded rows without needing isActive at all.
  private async getCurrentSubscriptionIds(): Promise<string[]> {
    // Prisma's query builder can't express "top 1 row per group" declaratively
    // (no DISTINCT ON / no id-of-groupBy-max) — a raw query is the direct fit.
    // Groups by user_id now (was approved_phone_id) — Subscription no longer has
    // that column at all (see schema.prisma's own comment on the model).
    const rows = await this.db.$queryRaw<{ id: string }[]>`
      SELECT DISTINCT ON (user_id, community_id) id
      FROM subscriptions
      ORDER BY user_id, community_id, created_at DESC
    `
    return rows.map(r => r.id)
  }

  private latestSubscriptionPerCommunity<T extends { communityId: string; createdAt: Date }>(subs: T[]): T[] {
    const seen = new Set<string>()
    const result: T[] = []
    for (const s of [...subs].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())) {
      if (seen.has(s.communityId)) continue
      seen.add(s.communityId)
      result.push(s)
    }
    return result
  }

  /** Community blocks of these members, keyed `${userId}:${communityId}`. */
  private async loadBlocks(userIds: string[]): Promise<Map<string, MemberCommunityBlockDTO>> {
    return (await this.loadBlocksByUser(userIds)).blocks
  }

  /** The same blocks, plus the ids of the communities each member is blocked from. */
  private async loadBlocksByUser(userIds: string[]): Promise<{ blocks: Map<string, MemberCommunityBlockDTO>; blockedByUser: Map<string, string[]> }> {
    const blocks = new Map<string, MemberCommunityBlockDTO>()
    const blockedByUser = new Map<string, string[]>()
    if (userIds.length === 0) return { blocks, blockedByUser }
    const rows = await this.db.communityBlock.findMany({ where: { userId: { in: userIds } } })
    for (const b of rows) {
      blocks.set(`${b.userId}:${b.communityId}`, { reason: b.reason, blockedAt: b.createdAt.toISOString() })
      blockedByUser.set(b.userId, [...(blockedByUser.get(b.userId) ?? []), b.communityId])
    }
    return { blocks, blockedByUser }
  }

  private buildSubDTO(s: {
    id: string
    communityId: string
    community: { name: string; isFree: boolean }
    payment: { toNumber(): number } | number
    paidOn: Date | null
    validUntil: Date | null
    isActive: boolean
  }, block: MemberCommunityBlockDTO | null = null): MemberSubscriptionDTO {
    return {
      id: s.id,
      communityId: s.communityId,
      communityName: s.community.name,
      isFree: s.community.isFree,
      payment: typeof s.payment === 'number' ? s.payment : s.payment.toNumber(),
      paidOn: s.paidOn ? s.paidOn.toISOString().split('T')[0]! : null,
      validUntil: s.validUntil ? s.validUntil.toISOString().split('T')[0]! : null,
      isActive: s.isActive,
      block,
    }
  }

  async getMemberById(userId: string, accessibleCommunityIds: string[] | null): Promise<MemberItemDTO> {
    // Fetched first so an unknown id / admin account is still a 404 rather than a 403.
    const member = await this.fetchMemberDTO(userId)
    await assertMemberAccess(this.db, accessibleCommunityIds, userId)
    return member
  }

  async resetMemberPassword(
    userId: string,
    newPassword: string,
    accessibleCommunityIds: string[] | null,
  ): Promise<MemberItemDTO> {
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user || user.role === 'admin') throw new NotFoundError('Member not found')
    await assertMemberAccess(this.db, accessibleCommunityIds, user.id)

    const passwordHash = await bcrypt.hash(newPassword, 12)
    // The new password and the end of every existing session happen together: a phone that was signed in with the old
    // password (or a stolen session) is signed out on its very next request.
    const [, sessions] = await this.db.$transaction([
      this.db.user.update({ where: { id: user.id }, data: { passwordHash } }),
      this.db.mobileSession.deleteMany({ where: { userId: user.id } }),
    ])

    logger.info({ userId, sessionsEnded: sessions.count }, 'admin.resetMemberPassword: password reset')

    // Email the member the password so they can sign in and change it. Never blocks or fails the reset. removeOnFail: the
    // job holds the password, so it is not kept around once its last attempt has failed.
    if (user.email) {
      try {
        await notificationsQueue.add(
          MEMBER_PASSWORD_RESET_EMAIL_JOB,
          { toEmail: user.email, name: user.name, newPassword },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: true },
        )
      } catch (err) {
        logger.error({ err, userId }, 'admin.resetMemberPassword: failed to enqueue password email job')
      }
    }

    return this.fetchMemberDTO(userId)
  }

  private async fetchMemberDTO(userId: string): Promise<MemberItemDTO> {
    const user = await this.db.user.findUnique({
      where: { id: userId },
      include: {
        subscriptions: {
          include: { community: { select: { id: true, name: true, isFree: true } } },
          orderBy: { createdAt: 'desc' },
        },
      },
    })
    if (!user || user.role === 'admin') throw new NotFoundError('Member not found')

    const ap = await this.db.approvedPhone.findUnique({ where: { phone: user.phone } })

    // "Current" per community = most recently created row, not isActive:true — see
    // getCurrentSubscriptionIds's comment on queryMembers for why.
    const { blocks, blockedByUser } = await this.loadBlocksByUser([user.id])
    const allSubs = this.latestSubscriptionPerCommunity(user.subscriptions)
    const sub = allSubs[0] ?? null
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const hasActiveSubscription = hasRunningPaidSubscription(allSubs, today)

    return {
      id: user.id,
      approvedPhoneId: ap?.id ?? null,
      source: ap ? 'admin' : 'self',
      name: ap?.name ?? user.name,
      phone: ap?.phone ?? user.phone,
      email: ap?.email ?? user.email,
      avatarUrl: user.avatarUrl,
      accountStatus: user.status,
      status: displayStatusOf(user, blockedByUser.get(user.id) ?? [], {}),
      registrationStatus: signUpStatus(user.passwordHash, ap),
      hasActiveSubscription,
      hasPaidSubscription: hasPaidSubscription(allSubs),
      createdAt: user.createdAt.toISOString(),
      suspensionReason: user.status === 'suspended' ? (user.suspensionReason ?? null) : null,
      subscription: sub ? this.buildSubDTO(sub, blocks.get(`${user.id}:${sub.communityId}`) ?? null) : null,
      allSubscriptions: allSubs.map(s => this.buildSubDTO(s, blocks.get(`${user.id}:${s.communityId}`) ?? null)),
    }
  }

  async updateMember(
    userId: string,
    data: UpdateMemberDTO,
    adminId: string,
    accessibleCommunityIds: string[] | null,
  ): Promise<MemberItemDTO> {
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user || user.role === 'admin') throw new NotFoundError('Member not found')
    await assertMemberAccess(this.db, accessibleCommunityIds, user.id)
    // Granting access to a community is the same act as POST /members — same rule.
    if (data.newCommunity) assertCommunityAccessFromToken(accessibleCommunityIds, data.newCommunity.communityId)

    // Nullable — a self-registered member has no ApprovedPhone row (yet; see the
    // newCommunity branch below, the one place that can change that).
    let ap = await this.db.approvedPhone.findUnique({ where: { phone: user.phone } })

    const normalizedPhone = normalizePhone(data.phone)
    if (!normalizedPhone) throw new BadRequestError('Invalid phone number')
    const email = data.email ?? null

    if (normalizedPhone !== user.phone) {
      // Checked against User (was ApprovedPhone) — phone is unique on User too, and a
      // self-registered user (no ApprovedPhone row) could otherwise slip past this
      // check entirely and hit an unhandled unique-constraint error on the write below.
      const phoneConflict = await this.db.user.findFirst({ where: { phone: normalizedPhone, id: { not: user.id } } })
      if (phoneConflict) throw new ConflictError('Phone number already in use', 'PHONE_EXISTS')
    }
    if (email && email !== user.email) {
      const emailConflict = await this.db.user.findUnique({ where: { email } })
      if (emailConflict && emailConflict.id !== user.id) {
        throw new ConflictError('Email address already in use', 'EMAIL_EXISTS')
      }
    }

    let addedCommunityName: string | null = null
    let newTerms: { payment: number; paidOn: Date | null; validUntil: Date | null } | null = null
    if (data.newCommunity) {
      const community = await this.db.community.findUnique({
        where: { id: data.newCommunity.communityId, deletedAt: null },
      })
      if (!community) throw new NotFoundError('Community not found')
      addedCommunityName = community.name
      newTerms = subscriptionTerms(community, data.newCommunity)
      const alreadyIn = await this.db.subscription.findFirst({
        where: { userId: user.id, communityId: data.newCommunity.communityId, isActive: true },
      })
      if (alreadyIn) throw new ConflictError('Member is already in this community', 'ALREADY_IN_COMMUNITY')
      await assertNotBlocked(this.db, user.id, data.newCommunity.communityId)
    }

    const newSubscriptionId = await this.db.$transaction(async tx => {
      await tx.user.update({
        where: { id: user.id },
        data: { name: data.name, phone: normalizedPhone, email },
      })
      if (ap) {
        await tx.approvedPhone.update({
          where: { id: ap.id },
          data: { name: data.name, phone: normalizedPhone, email },
        })
      }
      if (data.newCommunity && addedCommunityName && newTerms) {
        // Lazily create an ApprovedPhone if this was a self-registered member.
        // Subscription no longer requires one (see schema.prisma's own comment on
        // the model) — this is purely to make them a first-class member of the
        // admin roster going forward, not an FK requirement anymore. This is the
        // one point where a self-registered member's `source` permanently flips
        // from 'self' to 'admin' — a deliberate consequence of an admin actively
        // granting them community access, not a side effect of any other field
        // on this form. status: 'registered' (not the default 'pending') since
        // this person already has a working password.
        if (!ap) {
          ap = await tx.approvedPhone.create({
            data: { phone: normalizedPhone, name: data.name, email, status: 'registered', addedBy: adminId },
          })
        }
        const { validUntil, paidOn } = newTerms
        const sub = await tx.subscription.create({
          data: {
            userId: user.id,
            communityId: data.newCommunity.communityId,
            payment: newTerms.payment,
            paidOn,
            validUntil,
            isActive: true,
          },
        })
        await tx.notification.create({
          data: {
            communityId: data.newCommunity.communityId,
            userId: user.id,
            type: NotificationType.CommunityAdded,
            sourceId: sub.id,
            pushPending: true,
            title: `You've been added to ${addedCommunityName}`,
            message: activeUntilLine(validUntil),
            data: subscriptionRouting(data.newCommunity.communityId, 'community-added'),
          },
        })
        return sub.id
      }
      return null
    })

    if (data.newCommunity && addedCommunityName && newTerms) {
      // The plain email states when access ends, so it is only sent for a community that has an expiry. When the
      // community has a welcome kit the worker sends that instead (see NotificationsService#sendCommunityAddedEmail).
      if (email && newTerms.validUntil) {
        try {
          await notificationsQueue.add(
            COMMUNITY_ADDED_EMAIL_JOB,
            {
              toEmail: email,
              name: data.name,
              communityId: data.newCommunity.communityId,
              communityName: addedCommunityName,
              validTill: newTerms.validUntil.toISOString(),
            },
            { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
          )
        } catch (err) {
          logger.error({ err, userId }, 'admin.updateMember: failed to enqueue community-added email job')
        }
      } else if (email) {
        // No expiry, so no plain email, but a welcome kit does not need one.
        await enqueueWelcomeKitEmail({ toEmail: email, name: data.name, communityId: data.newCommunity.communityId })
      }

      if (newSubscriptionId) {
        try {
          await redis.publish(
            NOTIFICATIONS_PUBSUB_CHANNEL,
            JSON.stringify({
              userId: user.id,
              type: NotificationType.CommunityAdded,
              communityId: data.newCommunity.communityId,
              message: activeUntilLine(newTerms.validUntil),
              sourceId: newSubscriptionId,
            } satisfies LiveNotificationEvent),
          )
        } catch (err) {
          logger.error({ err, userId }, 'admin.updateMember: failed to publish live notification')
        }
        await queuePushFor(this.db, { userId: user.id, type: NotificationType.CommunityAdded, sourceId: newSubscriptionId }, {
          userIds: [user.id],
          title: `You've been added to ${addedCommunityName}`,
          body: activeUntilLine(newTerms.validUntil),
          data: subscriptionRouting(data.newCommunity.communityId, 'community-added'),
        })
      }
    }

    logger.info({ userId }, 'admin.updateMember: success')
    return this.fetchMemberDTO(userId)
  }

  async revokeMemberCommunity(userId: string, communityId: string): Promise<void> {
    const user = await this.db.user.findUnique({ where: { id: userId } })
    if (!user || user.role === 'admin') throw new NotFoundError('Member not found')

    const sub = await this.db.subscription.findFirst({
      where: { userId: user.id, communityId, isActive: true },
    })
    if (!sub) throw new NotFoundError('Active subscription not found for this community')

    const community = await this.db.community.findUnique({ where: { id: communityId }, select: { name: true } })

    await this.db.subscription.update({ where: { id: sub.id }, data: { isActive: false } })

    // Deliberately does NOT touch User.status/ApprovedPhone anymore, even when this
    // was the member's last remaining subscription. This used to auto-deactivate the
    // whole account (isActive:false) at that point — but "no active paid subscription"
    // is no longer an account-standing concern (see UserStatus's doc comment in
    // schema.prisma: expiry is tracked per-subscription, not account-wide), and once a
    // free/unpaid community tier exists, losing your last PAID community shouldn't
    // necessarily delete the account outright. Left as an open product decision rather
    // than guessed at here — flag before changing this.
    const remaining = await this.db.subscription.count({ where: { userId: user.id, isActive: true } })

    if (user.email) {
      try {
        await notificationsQueue.add(
          COMMUNITY_ACCESS_REMOVED_EMAIL_JOB,
          { toEmail: user.email, name: user.name, communityName: community?.name ?? '' },
          { attempts: 3, backoff: { type: 'exponential', delay: 5000 }, removeOnComplete: true, removeOnFail: { count: 500 } },
        )
      } catch (err) {
        logger.error({ err, userId, communityId }, 'admin.revokeMemberCommunity: failed to enqueue access-removed email job')
      }
    }

    logger.info({ userId, communityId, remaining }, 'admin.revokeMemberCommunity: success')
  }
}
