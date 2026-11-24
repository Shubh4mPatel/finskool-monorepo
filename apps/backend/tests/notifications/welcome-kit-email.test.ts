import { describe, it, expect } from 'vitest'
import { renderEmail } from '../../src/lib/email-templates.js'
import { buildWelcomeKitEmailData, markdownToEmailHtml } from '../../src/lib/welcome-kit-email.js'
import type { WelcomeKitDTO } from '../../src/modules/welcome-kits/welcome-kits.dto.js'

// The welcome-kit email is the community's kit (Admin > Welcome Kit) laid out in email-template/welcome-kit.html.
// These tests build the data and render the real template, so a placeholder the template needs but the builder
// forgets to fill shows up as a leftover {token}.

const VIDEO_A = 'https://www.youtube.com/watch?v=aqz-KE-bpKQ'
const VIDEO_B = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ'

const fullKit: WelcomeKitDTO = {
  communityId: 'c1',
  communityName: 'Investor Community',
  watchBeforeYouStart: {
    introMarkdown: 'Welcome to the **Investor Community**. Start with the videos.',
    youtubeUrls: [VIDEO_A, VIDEO_B],
  },
  capitalAllocation: {
    heroStat: '5 to 8 stocks',
    description: 'A focused portfolio beats a long list.',
    strategyTitle: 'Model portfolio split',
    strategies: [
      { priority: 1, value: '50%', label: 'Compounders' },
      { priority: 2, value: '30%', label: 'Value and turnaround' },
      { priority: 3, value: '20%', label: 'Cash and debt funds' },
    ],
  },
  strategyNotices: [
    { priority: 1, type: 'warning', heading: 'Think in years, not weeks', description: 'Hold for three to five years.' },
    { priority: 2, type: 'normal', heading: 'Research is for learning', description: 'Do your own checking.' },
  ],
  whatYouGet: [
    { priority: 1, text: 'Monthly research report' },
    { priority: 2, text: 'Monthly live Q&A' },
  ],
  updatedAt: new Date('2026-01-01'),
}

const emptyKit: WelcomeKitDTO = {
  ...fullKit,
  watchBeforeYouStart: null,
  capitalAllocation: null,
  strategyNotices: [],
  whatYouGet: [],
}

const titles: Record<string, string> = {
  [VIDEO_A]: 'How we pick stocks',
  [VIDEO_B]: 'Reading a balance sheet',
}

async function render(over: Partial<Parameters<typeof buildWelcomeKitEmailData>[0]> = {}) {
  const data = await buildWelcomeKitEmailData({
    name: 'Ritesh Kumar',
    communityName: 'Investor Community',
    communityType: 'Long Term',
    kit: fullKit,
    validTill: '2026-12-31T00:00:00.000Z',
    appUrl: 'https://play.google.com/store/apps/details?id=in.finskool21',
    fetchTitle: async url => titles[url] ?? null,
    ...over,
  })
  return renderEmail('welcome-kit', data)
}

describe('welcome-kit email', () => {
  it('lays out every part of the kit, addressed to the member', async () => {
    const { subject, html } = await render()

    expect(subject).toBe('Your welcome kit for Investor Community')
    expect(html).toContain('Hi Ritesh,')
    expect(html).toContain('LONG TERM')
    expect(html).toContain('Your access is active until')
    expect(html).toContain('31 Dec 2026')

    // Watch before you start: the intro (bold kept) and a tile per video, with its title, link and thumbnail.
    expect(html).toContain('Watch before you start')
    expect(html).toContain('<strong>Investor Community</strong>')
    expect(html).toContain('How we pick stocks')
    expect(html).toContain('Reading a balance sheet')
    expect(html).toContain(`href="${VIDEO_A}"`)
    expect(html).toContain('https://i.ytimg.com/vi/aqz-KE-bpKQ/hqdefault.jpg')

    // Capital allocation.
    expect(html).toContain('Capital Allocation')
    expect(html).toContain('5 to 8 stocks')
    expect(html).toContain('Model portfolio split')
    expect(html).toContain('Value and turnaround')

    // Notices: the warning in red, the normal one in amber, in the admin's order.
    expect(html).toContain('Think in years, not weeks')
    expect(html).toContain('#FEF2F2')
    expect(html).toContain('Research is for learning')
    expect(html).toContain('#FEFCE8')
    expect(html.indexOf('Think in years')).toBeLessThan(html.indexOf('Research is for learning'))

    // What you get, and the button.
    expect(html).toContain('What You get')
    expect(html).toContain('Monthly live Q&amp;A')
    expect(html).toContain('href="https://play.google.com/store/apps/details?id=in.finskool21"')
    expect(html).toContain('Open Investor Community')
  })

  it('leaves no unfilled {placeholder} behind', async () => {
    const { html } = await render()
    expect(html).not.toMatch(/\{\w+\}/)
  })

  it('leaves out every part the admin left empty', async () => {
    const { html } = await render({
      kit: { ...emptyKit, whatYouGet: [{ priority: 1, text: 'Monthly research report' }] },
      communityType: null,
      validTill: undefined,
      appUrl: '',
    })

    expect(html).toContain('What You get')
    expect(html).toContain('Monthly research report')
    expect(html).not.toContain('Watch before you start')
    expect(html).not.toContain('Capital Allocation')
    expect(html).not.toContain('#FEF2F2')
    expect(html).not.toContain('LONG TERM')
    expect(html).not.toContain('Your access is active until')
    expect(html).not.toContain('Open Investor Community')
    expect(html).not.toMatch(/\{\w+\}/)
  })

  it('leaves out the button when the app link is missing or not a web address', async () => {
    expect((await render({ appUrl: '' })).html).not.toContain('Open Investor Community')
    expect((await render({ appUrl: 'javascript:alert(1)' })).html).not.toContain('javascript:')
  })

  it('shows "Watch video N" for a video YouTube cannot give a title for, and skips links that are not YouTube', async () => {
    const { html } = await render({
      kit: {
        ...emptyKit,
        watchBeforeYouStart: { introMarkdown: '', youtubeUrls: [VIDEO_A, 'https://example.com/not-a-video', VIDEO_B] },
      },
      fetchTitle: async url => {
        if (url === VIDEO_A) throw new Error('timeout')
        return null
      },
    })

    expect(html).toContain('Watch video 1')
    expect(html).toContain('Watch video 2')
    expect(html).not.toContain('example.com')
    expect(html).not.toContain('Watch video 3')
  })

  it('never lets text the admin typed turn into markup', async () => {
    const { html } = await render({
      communityName: 'Club <script>alert(1)</script>',
      communityType: '<img src=x>',
      kit: {
        ...fullKit,
        watchBeforeYouStart: { introMarkdown: '<script>alert(2)</script> [bad](javascript:alert(3))', youtubeUrls: [] },
        capitalAllocation: { ...fullKit.capitalAllocation!, heroStat: '<b>9</b>' },
        strategyNotices: [{ priority: 1, type: 'normal', heading: '"><svg onload=alert(4)>', description: '' }],
        whatYouGet: [{ priority: 1, text: '<iframe src=//evil></iframe>' }],
      },
    })

    for (const raw of ['<script>', '<img src=x>', '<b>9</b>', '<svg', '<iframe']) expect(html).not.toContain(raw)
    expect(html).not.toContain('href="javascript:')
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
  })
})

describe('markdownToEmailHtml', () => {
  const style = { color: '#111111', fontSize: 14, lineHeight: 22 }

  it('turns the editor\'s markdown (paragraphs, bold, italic, links, lists) into email HTML', () => {
    const html = markdownToEmailHtml(
      'First **bold** and *slanted*.\n\nSee [the guide](https://example.com/a?x=1&y=2).\n\n- one\n- two\n\n1. first\n2. second',
      style,
    )

    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>slanted</em>')
    expect(html).toContain('href="https://example.com/a?x=1&amp;y=2"')
    expect(html).toContain('<ul')
    expect(html).toContain('<li style="margin:0 0 4px;">two</li>')
    expect(html).toContain('<ol')
    expect(html.match(/<p /g)).toHaveLength(2)
  })

  it('keeps a line break inside a paragraph, and drops the gap under the last block', () => {
    const html = markdownToEmailHtml('line one\nline two', style)
    expect(html).toBe(
      '<p style="margin:0 0 0; font-size:14px; line-height:22px; color:#111111;">line one<br>line two</p>',
    )
  })

  it('only links http(s) addresses', () => {
    const html = markdownToEmailHtml('[a](javascript:alert(1)) [b](https://ok.example)', style)
    expect(html).not.toContain('href="javascript')
    expect(html).toContain('href="https://ok.example"')
  })

  it('gives nothing for empty text', () => {
    expect(markdownToEmailHtml('  \n ', style)).toBe('')
  })
})
