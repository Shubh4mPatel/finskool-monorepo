import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest'
import request from 'supertest'

// No real mail: the worker's mailer is a spy, so what would have been sent can be read back.
const mailer = vi.hoisted(() => ({ sendMail: vi.fn() }))
vi.mock('../../src/lib/mailer.js', () => mailer)

import { createApp } from '../../src/app.js'
import {
  notificationsQueue,
  COMMUNITY_ADDED_EMAIL_JOB,
  WELCOME_EMAIL_JOB,
  WELCOME_KIT_EMAIL_JOB,
} from '../../src/lib/queue.js'
import { NotificationsService } from '../../src/modules/notifications/notifications.service.js'
import { prisma, resetDb, createAdmin, createCommunity, createMobileMember, daysFromNow, type TestAdmin } from '../helpers/fixtures.js'

// A member who joins a community with a welcome kit gets that kit by email. It replaces the plain "You've been
// added" email where there was one; a community without a kit behaves exactly as before.

const app = createApp()
const service = new NotificationsService(prisma)
const queueAdd = vi.mocked(notificationsQueue.add)
const sendMail = vi.mocked(mailer.sendMail)

const jobsNamed = (name: string) => queueAdd.mock.calls.filter(([n]) => n === name).map(([, payload]) => payload)

let boss: TestAdmin
let investor: { id: string; name: string }
let plain: { id: string; name: string }
let free: { id: string }

beforeEach(async () => {
  await resetDb()
  queueAdd.mockClear()
  sendMail.mockReset().mockResolvedValue(undefined)

  boss = await createAdmin({ isSuperAdmin: true })
  investor = await createCommunity(boss.id, { name: 'Investor Community' })
  await prisma.community.update({ where: { id: investor.id }, data: { type: 'Long Term' } })
  await prisma.communityKit.create({
    data: {
      communityId: investor.id,
      whatYouGet: [{ priority: 1, text: 'Monthly research report' }],
      strategyNotices: [{ priority: 1, type: 'warning', heading: 'Think in years, not weeks', description: '' }],
    },
  })
  plain = await createCommunity(boss.id, { name: 'Plain Club' })
  free = await createCommunity(boss.id, { name: 'Finskool Free', isFree: true })
})

afterAll(async () => {
  await prisma.$disconnect()
})

describe('sending the welcome kit', () => {
  it('emails the kit, with the member\'s name, the community label and when access ends', async () => {
    await service.sendWelcomeKitEmail({
      toEmail: 'ritesh@example.com',
      name: 'Ritesh Kumar',
      communityId: investor.id,
      validTill: new Date('2026-12-31').toISOString(),
    })

    expect(sendMail).toHaveBeenCalledTimes(1)
    const mail = sendMail.mock.calls[0]![0]
    expect(mail).toMatchObject({ to: 'ritesh@example.com', subject: 'Your welcome kit for Investor Community' })
    expect(mail.html).toContain('Hi Ritesh,')
    expect(mail.html).toContain('LONG TERM')
    expect(mail.html).toContain('Monthly research report')
    expect(mail.html).toContain('Think in years, not weeks')
    expect(mail.html).toContain('31 Dec 2026')
  })

  it('sends nothing for a community with no kit, an empty kit, no such community, or the free one', async () => {
    await prisma.communityKit.create({ data: { communityId: plain.id } }) // a kit row nobody filled in
    const gone = await createCommunity(boss.id, { name: 'Gone' })
    await prisma.communityKit.create({ data: { communityId: gone.id, whatYouGet: [{ priority: 1, text: 'x' }] } })
    await prisma.community.update({ where: { id: gone.id }, data: { deletedAt: new Date() } })

    for (const communityId of [plain.id, gone.id, free.id, '00000000-0000-4000-8000-000000000000']) {
      await service.sendWelcomeKitEmail({ toEmail: 'a@example.com', name: 'A', communityId })
    }
    expect(sendMail).not.toHaveBeenCalled()
  })

  it('replaces the plain "added to a community" email when the community has a kit', async () => {
    await service.sendCommunityAddedEmail({
      toEmail: 'ritesh@example.com',
      name: 'Ritesh Kumar',
      communityId: investor.id,
      communityName: investor.name,
      validTill: new Date('2026-12-31').toISOString(),
    })

    expect(sendMail).toHaveBeenCalledTimes(1)
    expect(sendMail.mock.calls[0]![0].subject).toBe('Your welcome kit for Investor Community')
  })

  it('still sends the plain email when the community has no kit, or the job predates the kit email', async () => {
    const base = { toEmail: 'ritesh@example.com', name: 'Ritesh Kumar', validTill: new Date('2026-12-31').toISOString() }
    await service.sendCommunityAddedEmail({ ...base, communityId: plain.id, communityName: plain.name })
    await service.sendCommunityAddedEmail({ ...base, communityName: investor.name }) // queued before communityId existed

    expect(sendMail.mock.calls.map(c => c[0].subject)).toEqual([
      "You've been added to Plain Club",
      "You've been added to Investor Community",
    ])
  })
})

describe('queued when a member joins a community', () => {
  it('an admin adding a new member: the account-setup welcome stays, and the kit follows', async () => {
    const res = await request(app)
      .post('/api/v1/admin/members')
      .set('Authorization', boss.auth)
      .send({
        phone: '98765 43210',
        name: 'Priya Sharma',
        email: 'priya@example.com',
        communityId: investor.id,
        payment: 4999,
        paidOn: daysFromNow(-1),
        validUntil: daysFromNow(90),
      })
    expect(res.status).toBe(201)

    expect(jobsNamed(WELCOME_EMAIL_JOB)).toHaveLength(1)
    expect(jobsNamed(WELCOME_KIT_EMAIL_JOB)).toEqual([
      expect.objectContaining({ toEmail: 'priya@example.com', name: 'Priya Sharma', communityId: investor.id, validTill: expect.any(String) }),
    ])
  })

  it('an admin adding a new member with no email on file: nothing to send to', async () => {
    const res = await request(app)
      .post('/api/v1/admin/members')
      .set('Authorization', boss.auth)
      .send({ phone: '98765 43210', name: 'Priya Sharma', email: '', communityId: investor.id, payment: 4999, paidOn: daysFromNow(-1), validUntil: daysFromNow(90) })
    expect(res.status).toBe(201)
    expect(queueAdd).not.toHaveBeenCalled()
  })

  it('an admin adding an existing member to a community: the "added" job now carries the community', async () => {
    const member = await createMobileMember({ name: 'Gauri', email: 'gauri@example.com' })
    const res = await request(app)
      .patch(`/api/v1/admin/members/${member.id}`)
      .set('Authorization', boss.auth)
      .send({
        name: 'Gauri',
        phone: member.phone,
        email: 'gauri@example.com',
        newCommunity: { communityId: investor.id, payment: 1999, paidOn: daysFromNow(-1), validUntil: daysFromNow(180) },
      })
    expect(res.status).toBe(200)

    expect(jobsNamed(COMMUNITY_ADDED_EMAIL_JOB)).toEqual([
      expect.objectContaining({ toEmail: 'gauri@example.com', communityId: investor.id, communityName: 'Investor Community' }),
    ])
    expect(jobsNamed(WELCOME_KIT_EMAIL_JOB)).toHaveLength(0) // one email, not two
  })
})
