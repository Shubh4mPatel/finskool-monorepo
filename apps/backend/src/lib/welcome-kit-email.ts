import { env } from '../config/env.js'
import type { StrategyNotice, WelcomeKitDTO } from '../modules/welcome-kits/welcome-kits.dto.js'
import { escapeHtml, firstNameOf, formatEmailDate } from './email-templates.js'
import { fetchYoutubeTitle, parseVideoLink } from './video-links.js'

// Builds the data for the `welcome-kit` email template (email-template/welcome-kit.html) from a community's kit.
// Each `*_html` value is a finished block of the email's table layout, or '' when the admin left that part empty,
// so a section nobody filled in is not in the email at all. Everything the admin typed is HTML-escaped here.

const SANS = 'Nunito, Helvetica, Arial, sans-serif'
const DISPLAY = 'Poppins, Helvetica, Arial, sans-serif'
const TEAL = '#108B8B'
const INK = '#153D3A'

interface TextStyle {
  color: string
  fontSize: number
  lineHeight: number
}

/** `**bold**`, `*italic*` and `[label](https://link)` on text that is already escaped. */
function inlineMarkdown(escaped: string): string {
  return escaped
    .replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      (_m, label: string, url: string) => `<a href="${url}" style="color:${TEAL}; text-decoration:underline;">${label}</a>`,
    )
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\s][^*]*?)\*(?!\*)/g, '$1<em>$2</em>')
}

type MarkdownBlock = { kind: 'p'; lines: string[] } | { kind: 'ul' | 'ol'; items: string[] }

function markdownBlocks(markdown: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = []
  let current = null as MarkdownBlock | null
  for (const raw of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (line === '') {
      current = null
      continue
    }
    const bullet = /^[-*+]\s+(.*)$/.exec(line)
    const ordered = /^\d+[.)]\s+(.*)$/.exec(line)
    const listKind = bullet ? 'ul' : ordered ? 'ol' : null
    const text = (bullet ?? ordered)?.[1]
    const openList = current && current.kind !== 'p' ? current : null
    if (listKind && text !== undefined) {
      if (openList && openList.kind === listKind) {
        openList.items.push(text)
      } else {
        current = { kind: listKind, items: [text] }
        blocks.push(current)
      }
    } else if (current && current.kind === 'p') {
      current.lines.push(line)
    } else if (openList) {
      // A wrapped line of the previous list item.
      const last = openList.items.length - 1
      openList.items[last] = `${openList.items[last] ?? ''} ${line}`
    } else {
      current = { kind: 'p', lines: [line] }
      blocks.push(current)
    }
  }
  return blocks
}

/**
 * The markdown the admin's editor produces (paragraphs, bold, italic, lists, links) as email-safe HTML.
 * The text is escaped before any markdown is read, so raw HTML in the kit can never reach the email, and a
 * link only survives when it starts with http(s)://.
 */
export function markdownToEmailHtml(markdown: string, style: TextStyle): string {
  const text = `font-size:${style.fontSize}px; line-height:${style.lineHeight}px; color:${style.color};`
  const blocks = markdownBlocks(markdown)
  return blocks
    .map((block, i) => {
      const gap = i === blocks.length - 1 ? '0' : '8px'
      if (block.kind === 'p') {
        return `<p style="margin:0 0 ${gap}; ${text}">${block.lines.map(l => inlineMarkdown(escapeHtml(l))).join('<br>')}</p>`
      }
      const items = block.items
        .map(item => `<li style="margin:0 0 4px;">${inlineMarkdown(escapeHtml(item))}</li>`)
        .join('')
      return `<${block.kind} style="margin:0 0 ${gap}; padding-left:20px; ${text}">${items}</${block.kind}>`
    })
    .join('')
}

/** One teal-headed box of the email: a title bar over a light body. `bodyPadding` is the CSS padding of the body. */
function section(title: string, bodyPadding: string, body: string): string {
  return `
                <tr>
                  <td class="px" style="padding:16px 32px 0;">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border:1px solid #A7D3D3; border-radius:12px; border-collapse:separate;">
                      <tr><td style="background:${TEAL}; border-radius:11px 11px 0 0; padding:12px 16px; font-family:${DISPLAY}; font-size:15px; font-weight:700; color:#FFFFFF;">${escapeHtml(title)}</td></tr>
                      <tr>
                        <td style="background:#F5F7F6; border-radius:0 0 11px 11px; padding:${bodyPadding}; font-family:${SANS};">${body}
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>`
}

interface VideoTile {
  url: string
  thumbnailUrl: string | null
  title: string
}

function videoTile(v: VideoTile): string {
  const href = escapeHtml(v.url)
  const thumb = v.thumbnailUrl
    ? `<a href="${href}" style="text-decoration:none;"><img src="${escapeHtml(v.thumbnailUrl)}" width="118" height="66" alt="Play video" style="display:block; width:118px; height:66px; object-fit:cover; border-radius:6px; border:0;"></a>`
    : `<a href="${href}" style="display:block; width:118px; height:66px; border-radius:6px; background:${INK}; text-decoration:none;">&nbsp;</a>`
  return `
                          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#FFFFFF; border-radius:10px; margin:0 0 10px;">
                            <tr>
                              <td width="128" style="padding:10px 0 10px 10px; vertical-align:middle;">${thumb}</td>
                              <td style="padding:10px 12px; vertical-align:middle; font-family:${SANS};">
                                <a href="${href}" style="font-size:14px; line-height:20px; font-weight:700; color:${INK}; text-decoration:none;">${escapeHtml(v.title)}</a><br>
                                <a href="${href}" style="font-size:12px; line-height:20px; font-weight:700; color:${TEAL}; text-decoration:none;">&#9654;&nbsp; Watch video</a>
                              </td>
                            </tr>
                          </table>`
}

/** The title YouTube has for each link; "Watch video 3" for one it cannot be asked about (offline, private, slow). */
async function videoTiles(urls: string[], fetchTitle: (url: string) => Promise<string | null>): Promise<VideoTile[]> {
  const parsed = urls.flatMap(url => {
    const p = parseVideoLink(url)
    return p && p.kind === 'youtube' ? [p] : []
  })
  return Promise.all(
    parsed.map(async (p, i) => {
      const title = await fetchTitle(p.canonicalUrl).catch(() => null)
      return { url: p.canonicalUrl, thumbnailUrl: p.thumbnailUrl, title: title ?? `Watch video ${i + 1}` }
    }),
  )
}

async function watchSection(kit: WelcomeKitDTO, fetchTitle: (url: string) => Promise<string | null>): Promise<string> {
  const watch = kit.watchBeforeYouStart
  if (!watch) return ''
  const intro = watch.introMarkdown.trim()
  const videos = await videoTiles(watch.youtubeUrls, fetchTitle)
  if (!intro && videos.length === 0) return ''
  const introHtml = intro
    ? `
                          <div style="margin:0 0 12px;">${markdownToEmailHtml(intro, { color: '#4A504D', fontSize: 14, lineHeight: 22 })}</div>`
    : ''
  return section('Watch before you start', '14px 14px 4px', introHtml + videos.map(videoTile).join(''))
}

function allocationSection(kit: WelcomeKitDTO): string {
  const cap = kit.capitalAllocation
  if (!cap) return ''
  const hero = cap.heroStat.trim()
  const description = cap.description.trim()
  const strategies = cap.strategies.filter(s => s.value.trim() !== '' || s.label.trim() !== '')
  if (!hero && !description && strategies.length === 0) return ''

  const heroBox =
    hero || description
      ? `
                          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#FFFFFF; border-radius:10px;">
                            <tr><td style="padding:14px 16px;">${
                              hero
                                ? `
                              <div style="font-family:${DISPLAY}; font-size:22px; line-height:30px; font-weight:700; color:${INK};">${escapeHtml(hero)}</div>`
                                : ''
                            }${
                              description
                                ? `
                              <div style="margin-top:${hero ? '4px' : '0'};">${markdownToEmailHtml(description, { color: '#6B706D', fontSize: 13, lineHeight: 20 })}</div>`
                                : ''
                            }
                            </td></tr>
                          </table>`
      : ''

  const title = cap.strategyTitle.trim()
  const split =
    strategies.length > 0
      ? `${
          title
            ? `
                          <div style="margin:${heroBox ? '16px' : '0'} 0 10px; font-family:${DISPLAY}; font-size:14px; font-weight:700; color:${INK};">${escapeHtml(title)}</div>`
            : ''
        }
                          <div style="font-size:0;${title || !heroBox ? '' : ' margin-top:10px;'}">${strategies
                            .map(
                              s =>
                                `<div class="tile" style="display:inline-block; vertical-align:top; width:48%; margin:0 2% 10px 0; background:#FFFFFF; border-radius:10px;"><div style="padding:12px 14px;"><div style="font-family:${DISPLAY}; font-size:18px; line-height:24px; font-weight:700; color:${INK};">${escapeHtml(s.value)}</div><div style="margin-top:2px; font-family:${SANS}; font-size:12px; line-height:18px; color:#6B706D;">${escapeHtml(s.label)}</div></div></div>`,
                            )
                            .join('')}</div>`
      : ''

  return section('Capital Allocation', '14px 14px 6px', heroBox + split)
}

function noticeBox(n: StrategyNotice, last: boolean): string {
  const warning = n.type === 'warning'
  const heading = warning ? '#DC2626' : '#C2410C'
  const body = warning ? '#B91C1C' : '#9A3412'
  const icon = warning
    ? `<td width="34" style="padding:14px 0 14px 14px; vertical-align:top; font-size:14px; line-height:20px; color:#DC2626;">&#9650;</td>`
    : `<td width="34" style="padding:14px 0 14px 14px; vertical-align:top;"><span style="display:inline-block; width:18px; height:18px; line-height:18px; border-radius:50%; background:#F59E0B; color:#FFFFFF; font-size:11px; font-weight:700; text-align:center;">i</span></td>`
  const description = n.description.trim()
  return `
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${warning ? '#FEF2F2' : '#FEFCE8'}; border:1px solid ${warning ? '#FECACA' : '#F3DE8A'}; border-radius:12px; border-collapse:separate; margin:0 0 ${last ? '0' : '10px'};">
                      <tr>
                        ${icon}
                        <td style="padding:14px 16px 14px 6px; vertical-align:top;">
                          <div style="font-size:14px; line-height:20px; font-weight:700; color:${heading};">${escapeHtml(n.heading)}</div>${
                            description
                              ? `
                          <div style="margin-top:2px;">${markdownToEmailHtml(description, { color: body, fontSize: 13, lineHeight: 20 })}</div>`
                              : ''
                          }
                        </td>
                      </tr>
                    </table>`
}

function noticesSection(kit: WelcomeKitDTO): string {
  const notices = kit.strategyNotices.filter(n => n.heading.trim() !== '')
  if (notices.length === 0) return ''
  return `
                <tr>
                  <td class="px" style="padding:16px 32px 0; font-family:${SANS};">${notices.map((n, i) => noticeBox(n, i === notices.length - 1)).join('')}
                  </td>
                </tr>`
}

function benefitsSection(kit: WelcomeKitDTO): string {
  const items = kit.whatYouGet.filter(i => i.text.trim() !== '')
  if (items.length === 0) return ''
  const rows = items
    .map(
      i => `
                          <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 10px;"><tr>
                            <td width="26" style="vertical-align:top;"><span style="display:inline-block; width:18px; height:18px; line-height:18px; border-radius:50%; background:${TEAL}; color:#FFFFFF; font-size:11px; font-weight:700; text-align:center;">&#10003;</span></td>
                            <td>${markdownToEmailHtml(i.text, { color: INK, fontSize: 14, lineHeight: 20 })}</td>
                          </tr></table>`,
    )
    .join('')
  return section('What You get', '14px 16px 6px', rows)
}

/** The button under the kit; nothing when MOBILE_APP_URL is not set (or is not a web address). */
function ctaRow(communityName: string, appUrl: string): string {
  if (!/^https?:\/\//i.test(appUrl)) return ''
  return `
                <tr>
                  <td class="px" align="center" style="padding:24px 32px 8px;">
                    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
                      <td style="background:${TEAL}; border-radius:10px;">
                        <a href="${escapeHtml(appUrl)}" target="_blank" style="display:inline-block; padding:13px 26px; font-family:${SANS}; font-size:14px; font-weight:700; color:#FFFFFF; text-decoration:none;">Open ${escapeHtml(communityName)} &rarr;</a>
                      </td>
                    </tr></table>
                  </td>
                </tr>`
}

export interface WelcomeKitEmailInput {
  /** The member's full name. */
  name: string
  communityName: string
  /** The community's label, e.g. "Long Term"; shown as a badge. */
  communityType: string | null
  kit: WelcomeKitDTO
  /** ISO. When the member's access ends; the email says so when given. */
  validTill?: string | undefined
  /** Overrides MOBILE_APP_URL (tests). */
  appUrl?: string | undefined
  /** Overrides the YouTube title lookup (tests). */
  fetchTitle?: ((canonicalUrl: string) => Promise<string | null>) | undefined
}

/** The `data` for renderEmail('welcome-kit', …). */
export async function buildWelcomeKitEmailData(input: WelcomeKitEmailInput): Promise<Record<string, string>> {
  const { kit, communityName } = input
  const type = input.communityType?.trim()
  return {
    first_name: firstNameOf(input.name),
    community_name: communityName,
    type_badge_html: type
      ? `<span style="display:inline-block; padding:3px 10px; border-radius:999px; background:#E6F2F0; font-size:11px; font-weight:700; letter-spacing:0.6px; color:${TEAL};">${escapeHtml(type.toUpperCase())}</span>`
      : '',
    access_line_html: input.validTill
      ? `<p style="margin:10px 0 0; font-size:15px; line-height:24px; color:#4A504D;">Your access is active until <strong style="color:#1A1F1E;">${escapeHtml(formatEmailDate(input.validTill))}</strong>.</p>`
      : '',
    watch_html: await watchSection(kit, input.fetchTitle ?? fetchYoutubeTitle),
    allocation_html: allocationSection(kit),
    notices_html: noticesSection(kit),
    benefits_html: benefitsSection(kit),
    cta_html: ctaRow(communityName, input.appUrl ?? env.email.mobileAppUrl),
  }
}
