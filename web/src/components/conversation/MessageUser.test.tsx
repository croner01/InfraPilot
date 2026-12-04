import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

const { downloadAttachment } = vi.hoisted(() => ({
  downloadAttachment: vi.fn(() => Promise.resolve()),
}))
vi.mock('../../lib/api.js', () => ({ downloadAttachment }))

import { MessageUser } from './MessageUser.js'
import type { SessionAttachment } from '../../lib/api.js'

const pcap: SessionAttachment = {
  id: 'a1',
  name: 'capture.pcap',
  size: 12 * 1024 * 1024,
  kind: 'capture',
  kindLabel: '抓包',
  mime: 'application/vnd.tcpdump.pcap',
  workspacePath: 'uploads/a1-capture.pcap',
}

describe('MessageUser', () => {
  beforeEach(() => {
    downloadAttachment.mockClear()
  })

  it('renders user message content', () => {
    render(<MessageUser content="order-api Pod 一直在重启" />)
    const body = screen.getByText('order-api Pod 一直在重启')
    expect(body.className).toContain('msg-user__body')
  })

  it('渲染随消息上传的附件，并在点击时带 token 下载', async () => {
    render(<MessageUser content="看这个抓包" sessionId="s1" attachments={[pcap]} />)
    expect(screen.getByText('capture.pcap')).toBeTruthy()
    expect(screen.getByText('12 MB')).toBeTruthy()

    await userEvent.click(screen.getByTitle('下载 capture.pcap'))
    expect(downloadAttachment).toHaveBeenCalledWith('s1', pcap)
  })

  it('没有会话 id 时不触发下载（避免 401 空跳）', async () => {
    render(<MessageUser content="看这个抓包" attachments={[pcap]} />)
    await userEvent.click(screen.getByTitle('下载 capture.pcap'))
    expect(downloadAttachment).not.toHaveBeenCalled()
  })

  it('没有附件时不留空容器', () => {
    const { container } = render(<MessageUser content="只有文字" />)
    expect(container.querySelector('.msg-user__files')).toBeNull()
  })
})
