import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AttachmentChips } from './AttachmentChips.js'
import type { SessionAttachment } from '../../lib/api.js'

const capture: SessionAttachment = {
  id: 'a1',
  name: 'capture.pcap',
  size: 12 * 1024 * 1024,
  kind: 'capture',
  kindLabel: '抓包',
  mime: 'application/vnd.tcpdump.pcap',
  workspacePath: 'uploads/a1-capture.pcap',
}

const doc: SessionAttachment = {
  id: 'b2',
  name: '巡检报告.docx',
  size: 36 * 1024,
  kind: 'document',
  kindLabel: '文档',
  mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  workspacePath: 'uploads/b2-巡检报告.docx',
}

describe('AttachmentChips', () => {
  it('列出待发送文件与大小', () => {
    render(<AttachmentChips files={[capture, doc]} onRemove={() => {}} />)
    expect(screen.getByText('capture.pcap')).toBeTruthy()
    expect(screen.getByText('12 MB')).toBeTruthy()
    expect(screen.getByText('36 KB')).toBeTruthy()
    expect(screen.getByText('PCAP')).toBeTruthy()
  })

  it('点 × 回传附件 id', async () => {
    const onRemove = vi.fn()
    render(<AttachmentChips files={[capture]} onRemove={onRemove} />)
    await userEvent.click(screen.getByRole('button', { name: '移除 capture.pcap' }))
    expect(onRemove).toHaveBeenCalledWith('a1')
  })

  it('上传中显示文件名与状态，不算进已就绪列表', () => {
    render(<AttachmentChips files={[]} uploading={['big.pcap']} onRemove={() => {}} />)
    expect(screen.getByText('big.pcap')).toBeTruthy()
    expect(screen.getByText('上传中')).toBeTruthy()
  })

  it('错误信息用 alert 语义暴露给读屏', () => {
    render(<AttachmentChips files={[]} error="capture.pcap：超过单文件上限 25MB" onRemove={() => {}} />)
    expect(screen.getByRole('alert').textContent).toContain('25MB')
  })

  it('什么都没有时不渲染空壳', () => {
    const { container } = render(<AttachmentChips files={[]} onRemove={() => {}} />)
    expect(container.firstChild).toBeNull()
  })
})
