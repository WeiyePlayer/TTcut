import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentPage, resetAgentPromptGroup } from '../src/renderer/AgentPage';
import { messages } from '../src/renderer/i18n';
import type { AgentStatus } from '../src/shared/agent';

const setupPath = '/Users/me/Library/Application Support/TTcut/agent/SETUP.md';
let status: AgentStatus;
let copyText: ReturnType<typeof vi.fn>;

function install() {
  copyText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(window, 'ttcut', {
    configurable: true,
    value: { getAgentStatus: vi.fn(async () => status), copyText },
  });
}

function page(language: 'zh-CN' | 'en' = 'zh-CN') {
  return render(<AgentPage language={language} translations={messages(language)} />);
}

function promptTexts(): string[] {
  return within(screen.getByRole('list')).getAllByRole('listitem').map((item) => item.querySelector('p')!.textContent!);
}

describe('AgentPage', () => {
  beforeEach(() => {
    status = { endpoint: 'ready', setup_path: setupPath, last_call: null, available_features: ['jobs', 'settings_resolve'] };
    window.localStorage.clear();
    resetAgentPromptGroup();
    install();
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('shows the setup sentence with the real path and copies it', async () => {
    page();
    const sentence = `请读取「${setupPath}」，为当前 Agent 配置 TTcut CLI，在支持时安装配套 Skill，检查版本和可用能力，然后告诉我能做什么。`;
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: '复制' })[0]!);
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(sentence));
    expect(await screen.findByRole('button', { name: '已复制' })).toBeInTheDocument();
    // Copying alone is not proof that an agent can call TTcut.
    expect(screen.getByText('尚未收到 Agent 调用')).toBeInTheDocument();
  });

  it('selects the text for manual copying when the clipboard fails', async () => {
    page();
    await screen.findByText(/请读取/);
    copyText.mockRejectedValueOnce(new Error('denied'));
    fireEvent.click(screen.getAllByRole('button', { name: '复制' })[0]!);
    expect(await screen.findByRole('alert')).toHaveTextContent('复制失败');
    expect(window.getSelection()?.toString()).toContain(setupPath);
  });

  it('shows verified only after a real call, and picks it up while open', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    page('en');
    expect(await screen.findByText('No agent has called TTcut yet')).toBeInTheDocument();
    status = { ...status, last_call: { at: '2026-12-16T13:07:26.235Z', command: 'capabilities' } };
    await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
    expect(await screen.findByText('Verified callable')).toBeInTheDocument();
    expect(screen.getByText(/\(capabilities\)/)).toBeInTheDocument();
  });

  it('explains when the CLI or the setup file is unavailable', async () => {
    status = { endpoint: 'unavailable', setup_path: null, last_call: null, available_features: [] };
    page();
    expect(await screen.findByText(/TTcut CLI 暂时无法连接/)).toBeInTheDocument();
    expect(screen.getByText(/配置文件暂时无法生成/)).toBeInTheDocument();
    expect(screen.getByText(/当前只能检查状态/)).toBeInTheDocument();
    await waitFor(() => expect(promptTexts()).toEqual(['TTcut 现在能帮我做什么？检查一下是否都准备好了。']));
  });

  it('keeps the group across page switches, changes it on demand and on a cold start', async () => {
    const first = page();
    await waitFor(() => expect(promptTexts()).toHaveLength(3));
    const group = promptTexts();
    first.unmount();

    const second = page();
    await waitFor(() => expect(promptTexts()).toEqual(group));
    fireEvent.click(screen.getByRole('button', { name: '换一批' }));
    const shuffled = promptTexts();
    expect(shuffled).toHaveLength(3);
    expect(shuffled.filter((text) => group.includes(text))).toEqual([]);
    second.unmount();

    resetAgentPromptGroup();
    page();
    await waitFor(() => expect(promptTexts()).toHaveLength(3));
    expect(promptTexts().filter((text) => shuffled.includes(text))).toEqual([]);
  });

  it('copies each prompt on its own', async () => {
    page();
    await waitFor(() => expect(promptTexts()).toHaveLength(3));
    const rows = within(screen.getByRole('list')).getAllByRole('listitem');
    fireEvent.click(within(rows[1]!).getByRole('button', { name: '复制' }));
    await waitFor(() => expect(copyText).toHaveBeenCalledWith(promptTexts()[1]));
  });
});
