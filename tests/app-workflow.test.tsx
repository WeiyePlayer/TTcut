import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from '../src/renderer/App';
import { CUSTOM_GUIDE_STORAGE_KEY } from '../src/renderer/custom-guide-preference';
import { SUPPORT_PROMPT_SNOOZE_MS, SUPPORT_PROMPT_SNOOZE_STORAGE_KEY } from '../src/domain/support-prompt';
import type { AppEvent, BootstrapData, SelectedVideo, TTcutApi } from '../src/shared/api';
import type { CustomEditorDraft, UpdateState, VideoMetadata } from '../src/shared/contracts';
import { analysisResultSchema } from '../src/shared/contracts';
import hybridProvenance from './fixtures/hybrid-provenance.json';
import sourceTimeProvenance from './fixtures/hybrid-provenance-v4.json';

/** The custom editor's export button is named after what it will write. */
const EXPORT_BUTTON = /^(Export (video|clips|XML)|Clips \+ XML)$/;

function openExportOptions() {
  const toggle = screen.getByRole('button', { name: 'Export options' });
  if (toggle.getAttribute('aria-expanded') !== 'true') fireEvent.click(toggle);
}

const bootstrap: BootstrapData = {
  version: '1.3.12',
  settings: {
    language: 'zh-CN',
    calibration_method: 'automatic',
    pre_roll_seconds: 2.5,
    post_roll_seconds: 1,
    normalize_variable_frame_rate: false,
    analysis_mode: 'standard',
  },
  components: {
    analysis: {
      available: true,
      version: 'Python 3.12.13',
      path: 'C:\\runtime\\python.exe',
      acceleration: 'cuda',
      detail: null,
    },
    media: {
      available: true,
      version: 'ffmpeg 8.1',
      path: 'C:\\ffmpeg\\ffmpeg.exe',
      active_encoder: 'libopenh264',
      x264_available: false,
      detail: null,
    },
  },
  platformCompatibility: {
    status: 'supported',
    reason: 'supported',
    platform: 'win32',
    architecture: 'x64',
    build_number: 26100,
    installation_type: 'Client',
  },
  logsPath: 'C:\\logs',
};

function metadata(path: string): VideoMetadata {
  return {
    path,
    duration_seconds: 10,
    width: 1280,
    height: 720,
    fps: 30,
    variable_frame_rate: false,
    video_codec: 'h264',
    audio_codec: 'aac',
    container: 'mp4',
  };
}

const calibration = {
  video_width: 1280,
  video_height: 720,
  points: {
    top_left: [300, 200] as [number, number],
    top_right: [900, 200] as [number, number],
    bottom_right: [1000, 600] as [number, number],
    bottom_left: [200, 600] as [number, number],
  },
};

describe('App workflow notices and multi-task entry', () => {
  let taskListener: ((event: AppEvent) => void) | null;
  let updateListener: ((state: UpdateState) => void) | null;
  let selectVideos: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    bootstrap.settings.language = 'zh-CN';
    delete bootstrap.settings.scoreboard_style;
    window.localStorage.clear();
    window.localStorage.setItem(CUSTOM_GUIDE_STORAGE_KEY, '1');
    taskListener = null;
    updateListener = null;
    selectVideos = vi.fn().mockResolvedValue([]);
    const api = {
      bootstrap: vi.fn().mockResolvedValue(bootstrap),
      onTaskEvent: vi.fn((listener: (event: AppEvent) => void) => {
        taskListener = listener;
        return () => { taskListener = null; };
      }),
      onCloseRequested: vi.fn(() => () => undefined),
      onUpdateState: vi.fn((listener: (state: UpdateState) => void) => {
        updateListener = listener;
        return () => { updateListener = null; };
      }),
      checkForUpdates: vi.fn().mockResolvedValue({ status: 'available', version: '1.4.0', message: null }),
      downloadUpdate: vi.fn().mockResolvedValue({ status: 'downloading', version: '1.4.0', message: null }),
      skipUpdate: vi.fn().mockResolvedValue({ status: 'skipped', version: '1.4.0', message: null }),
      restartToUpdate: vi.fn().mockResolvedValue(undefined),
      getUpdateState: vi.fn().mockResolvedValue({
        status: 'idle',
        version: null,
        message: null,
      }),
      openExternalUrl: vi.fn().mockResolvedValue(undefined),
      revealLogs: vi.fn().mockResolvedValue(undefined),
      refreshComponents: vi.fn().mockResolvedValue(bootstrap.components),
      revealOutput: vi.fn().mockResolvedValue(undefined),
      selectVideos,
      pathForDroppedFile: vi.fn((file: File) => `C:\\video\\${file.name}`),
      acceptDroppedVideo: vi.fn((path: string) => Promise.resolve({
        path,
        name: path.split('\\').at(-1) ?? path,
        size: 100,
        mediaUrl: 'ttcut-media://dropped',
      })),
      probeVideo: vi.fn((path: string) => Promise.resolve(metadata(path))),
      startAutoCalibration: vi.fn().mockResolvedValue('calibration-task-1'),
      startAnalysis: vi.fn().mockResolvedValue('analysis-task-1'),
      startExport: vi.fn().mockResolvedValue('export-task-1'),
      cancelTask: vi.fn().mockResolvedValue(undefined),
      listHistory: vi.fn().mockResolvedValue([]),
      saveCustomEditorDraft: vi.fn().mockResolvedValue(undefined),
      reportCustomEditor: vi.fn(),
      saveSettings: vi.fn((settings) => Promise.resolve(settings)),
    } as unknown as TTcutApi;
    Object.defineProperty(window, 'ttcut', { configurable: true, value: api });
  });

  afterEach(() => {
    bootstrap.settings.language = 'zh-CN';
    bootstrap.components.analysis.acceleration = 'cuda';
    bootstrap.components.media.available = true;
    window.localStorage.clear();
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('shows a safe verification error with a manual-download action', async () => {
    bootstrap.settings.language = 'en';
    vi.mocked(window.ttcut.getUpdateState).mockResolvedValue({
      status: 'error',
      version: null,
      message: 'UPDATE_VERIFICATION_FAILED',
    });
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));

    expect(await screen.findByText('The downloaded update could not be verified. Download it manually from the official release page.')).toBeVisible();
    const manualDownload = screen.getByRole('button', { name: 'Download update manually' });
    fireEvent.click(manualDownload);
    expect(window.ttcut.openExternalUrl).toHaveBeenCalledWith('https://github.com/WeiyePlayer/TTcut/releases');
  });

  it.each(['zh-CN', 'en'] as const)('reports a failed component check without claiming files are missing (%s)', async (language) => {
    bootstrap.settings.language = language;
    vi.mocked(window.ttcut.refreshComponents).mockResolvedValue({
      ...bootstrap.components,
      analysis: { ...bootstrap.components.analysis, available: false, version: null, detail: 'ANALYSIS_RUNTIME_SELF_TEST_FAILED' },
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: language === 'en' ? 'Settings' : '设置' }));
    fireEvent.click(screen.getByRole('button', { name: language === 'en' ? 'Check again' : '重新检查' }));
    const result = await screen.findByRole('dialog', { name: language === 'en' ? 'Component check result' : '组件检测结果' });
    expect(within(result).getByText(language === 'en' ? 'Analysis component failed the self-check' : '分析组件自检未通过')).toBeVisible();
    expect(within(result).getByText(/app\.log/)).toBeVisible();
    expect(within(result).queryByText(/Missing|缺少|损坏|damaged/)).toBeNull();
    fireEvent.click(within(result).getByRole('button', { name: language === 'en' ? 'Open logs folder' : '打开日志文件夹' }));
    expect(window.ttcut.revealLogs).toHaveBeenCalledTimes(1);
  });

  it('opens the Agent page from the sidebar and returns to the video selection', async () => {
    Object.assign(window.ttcut, {
      getAgentStatus: vi.fn().mockResolvedValue({ endpoint: 'ready', setup_path: '/kit/SETUP.md', last_call: null, available_features: ['jobs'] }),
    });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Agent' }));
    expect(await screen.findByRole('heading', { name: 'TTcut CLI' })).toBeVisible();
    expect(await screen.findByText(/请读取「\/kit\/SETUP\.md」/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '自动剪辑' }));
    expect(screen.queryByRole('heading', { name: 'TTcut CLI' })).not.toBeInTheDocument();
  });

  it('offers update, later and skip choices without starting a download', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '选择比赛视频' });
    act(() => updateListener?.({ status: 'available', version: '1.4.0', message: null }));
    const prompt = screen.getByRole('dialog', { name: '发现新版本' });
    expect(prompt).toHaveFocus();
    expect(within(prompt).getByRole('button', { name: '立即更新' })).toBeVisible();
    expect(within(prompt).getByRole('button', { name: '跳过此版本' })).toBeVisible();
    expect(window.ttcut.downloadUpdate).not.toHaveBeenCalled();
    fireEvent.click(within(prompt).getByRole('button', { name: '稍后提醒' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => updateListener?.({ status: 'available', version: '1.4.0', message: null }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.ttcut.skipUpdate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    fireEvent.click(screen.getByRole('button', { name: '查看更新' }));
    expect(screen.getByRole('dialog', { name: '发现新版本' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '立即更新' }));
    await waitFor(() => expect(window.ttcut.downloadUpdate).toHaveBeenCalledWith('1.4.0'));
    expect(await screen.findByRole('button', { name: '正在下载…' })).toBeDisabled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.ttcut.restartToUpdate).not.toHaveBeenCalled();
  });

  it('lets a user skip a version and reconsider it in a manual check', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '选择比赛视频' });
    act(() => updateListener?.({ status: 'available', version: '1.4.0', message: null }));
    fireEvent.click(screen.getByRole('button', { name: '跳过此版本' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(window.ttcut.skipUpdate).toHaveBeenCalledWith('1.4.0');
    expect(window.ttcut.downloadUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(screen.getByText('已跳过版本 1.4.0，手动检查更新可重新选择。')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
    expect(await screen.findByRole('dialog', { name: '发现新版本' })).toBeVisible();
    expect(window.ttcut.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('keeps the update offer when saving the skip fails', async () => {
    vi.mocked(window.ttcut.skipUpdate).mockRejectedValueOnce(new Error('read-only'));
    render(<App />);
    await screen.findByRole('heading', { name: '选择比赛视频' });
    act(() => updateListener?.({ status: 'available', version: '1.4.0', message: null }));
    fireEvent.click(screen.getByRole('button', { name: '跳过此版本' }));
    expect(await screen.findByText('更新操作失败，请重试。')).toBeVisible();
    expect(screen.getByRole('dialog', { name: '发现新版本' })).toBeVisible();
    expect(screen.getByRole('button', { name: '跳过此版本' })).toBeEnabled();
  });

  it('offers a later restart and installs only after the restart button is clicked', async () => {
    bootstrap.settings.language = 'en';
    render(<App />);
    await screen.findByRole('heading', { name: 'Choose match videos' });
    act(() => updateListener?.({ status: 'downloaded', version: '1.4.0', message: null }));
    expect(screen.getByRole('dialog', { name: 'Update downloaded' })).toBeVisible();
    expect(window.ttcut.restartToUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Restart later' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restart now' }));
    await waitFor(() => expect(window.ttcut.restartToUpdate).toHaveBeenCalledTimes(1));
  });

  it('shows the English update choices and dismisses with Escape', async () => {
    bootstrap.settings.language = 'en';
    render(<App />);
    await screen.findByRole('heading', { name: 'Choose match videos' });
    act(() => updateListener?.({ status: 'available', version: '1.4.0', message: null }));
    const prompt = screen.getByRole('dialog', { name: 'New version available' });
    expect(within(prompt).getByRole('button', { name: 'Skip this version' })).toBeVisible();
    expect(within(prompt).getByRole('button', { name: 'Remind me later' })).toBeVisible();
    fireEvent.keyDown(prompt, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(window.ttcut.downloadUpdate).not.toHaveBeenCalled();
  });

  it('does not expose an export strategy setting', async () => {
    bootstrap.settings.language = 'en';
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: 'Settings' }));

    expect(screen.queryByRole('heading', { name: 'Export strategy' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Compatible mode|Fast segmented mode/ })).toBeNull();
  });

  it('keeps the video selection page copy to its two requested messages', async () => {
    render(<App />);

    await screen.findByRole('heading', { name: '选择比赛视频' });
    expect(screen.getByRole('button', { name: '从电脑选择' })).toBeVisible();
    expect(document.querySelector('.drop-zone .drop-icon')).toBeVisible();
    expect(screen.queryByText('选择 MP4 或 MOV 比赛视频开始本地分析，支持多任务批量处理。')).toBeNull();
    expect(screen.queryByText('或将 MP4 / MOV 文件拖到这里')).toBeNull();
    expect(screen.queryByText(/单个|一次只能处理一个/)).toBeNull();
  });

  it('shows video probe progress and advances after metadata is ready', async () => {
    const selected = {
      path: 'C:\\video\\long-match.mp4', name: 'long-match.mp4', size: 100, mediaUrl: 'ttcut-media://long-match',
    };
    let resolveProbe!: (value: VideoMetadata) => void;
    selectVideos.mockResolvedValue([selected]);
    vi.mocked(window.ttcut.probeVideo).mockImplementationOnce(() => new Promise((resolve) => { resolveProbe = resolve; }));
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));

    const loading = await screen.findByRole('button', { name: '正在读取视频' });
    expect(loading).toBeDisabled();
    expect(loading).toHaveAttribute('aria-busy', 'true');

    await act(async () => resolveProbe(metadata(selected.path)));
    expect(await screen.findByRole('heading', { name: '标定球桌' })).toBeVisible();
  });

  it('accepts a dropped video and advances after probing it', async () => {
    const file = new File(['video'], '拖放比赛.mp4', { type: 'video/mp4' });
    render(<App />);

    const dropZone = await screen.findByRole('button', { name: '从电脑选择' });
    fireEvent.drop(dropZone, { dataTransfer: { files: [file] } });

    expect(await screen.findByRole('heading', { name: '标定球桌' })).toBeVisible();
    expect(window.ttcut.pathForDroppedFile).toHaveBeenCalledWith(file);
    expect(window.ttcut.acceptDroppedVideo).toHaveBeenCalledWith('C:\\video\\拖放比赛.mp4');
    expect(window.ttcut.probeVideo).toHaveBeenCalledWith('C:\\video\\拖放比赛.mp4');
  });

  it('reports a file-picker failure instead of leaving the selection page stuck', async () => {
    selectVideos.mockRejectedValue(new Error('INVALID_INPUT'));
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));

    expect(await screen.findByRole('heading', { name: '无法完成操作' })).toBeVisible();
    expect(screen.getByText('INVALID_INPUT')).toBeVisible();
  });

  it('drives Mac hardware decoding and encoding from one switch that is off by default', async () => {
    Object.defineProperty(window.ttcut, 'platform', { value: 'darwin', configurable: true });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    expect(screen.getByText('使用 Mac 时使用硬件加速分析、导出过程。')).toBeVisible();
    expect(screen.getAllByRole('heading', { name: '硬件加速' })).toHaveLength(1);
    expect(screen.queryByRole('radiogroup', { name: '分析时使用硬件解码' })).toBeNull();
    const group = within(screen.getByRole('radiogroup', { name: '硬件加速' }));
    expect(group.getByRole('radio', { name: '关闭' })).toBeChecked();
    fireEvent.click(group.getByRole('radio', { name: '开启' }));
    await waitFor(() => expect(window.ttcut.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      mac_hardware_decode: true, mac_hardware_encode: true,
    })));
    expect(group.getByRole('radio', { name: '开启' })).toBeChecked();
  });

  it('asks legacy Mac users with one hardware option on to choose, without preselecting', async () => {
    Object.defineProperty(window.ttcut, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(window.ttcut.bootstrap).mockResolvedValue({ ...bootstrap, settings: { ...bootstrap.settings, mac_hardware_decode: true, mac_hardware_encode: false } });
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    const group = within(screen.getByRole('radiogroup', { name: '硬件加速' }));
    expect(await screen.findByText('沿用原设置，请选择统一开启或关闭')).toBeVisible();
    expect(group.getByRole('radio', { name: '开启' })).not.toBeChecked();
    expect(group.getByRole('radio', { name: '关闭' })).not.toBeChecked();
    expect(window.ttcut.saveSettings).not.toHaveBeenCalled();
    fireEvent.click(group.getByRole('radio', { name: '关闭' }));
    await waitFor(() => expect(window.ttcut.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      mac_hardware_decode: false, mac_hardware_encode: false,
    })));
    expect(screen.queryByText('沿用原设置，请选择统一开启或关闭')).toBeNull();
  });

  it('restores the shown Mac hardware setting when saving fails', async () => {
    Object.defineProperty(window.ttcut, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(window.ttcut.saveSettings).mockRejectedValueOnce(new Error('SETTINGS_WRITE_FAILED'));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    const group = within(screen.getByRole('radiogroup', { name: '硬件加速' }));
    fireEvent.click(group.getByRole('radio', { name: '开启' }));
    expect(await screen.findByText('设置未能保存，已恢复原设置。')).toBeVisible();
    expect(group.getByRole('radio', { name: '关闭' })).toBeChecked();
  });

  it('groups both timing controls into one card and applies the glass-radio style to settings choices', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));

    expect(screen.queryByRole('heading', { name: '硬件加速' })).toBeNull();
    const timingCard = document.querySelector('.timing-settings-card');
    expect(timingCard).not.toBeNull();
    expect(document.querySelectorAll('.timing-settings-card')).toHaveLength(1);
    expect(within(timingCard as HTMLElement).getByRole('heading', { name: '回合前时间' })).toBeVisible();
    expect(within(timingCard as HTMLElement).getByRole('heading', { name: '回合后时间' })).toBeVisible();
    expect(screen.getByRole('radio', { name: '简体中文' })).toBeChecked();
    expect(screen.getByRole('radio', { name: '自动' })).toBeChecked();
    expect(screen.getByRole('radiogroup', { name: '语言' })).toHaveClass('glass-radio-group');
    expect(within(screen.getByRole('radiogroup', { name: '回合前时间' })).getByRole('radio', { name: '中' })).toBeChecked();
    expect(within(screen.getByRole('radiogroup', { name: '回合后时间' })).getByRole('radio', { name: '短' })).toBeChecked();
  });

  it('offers the processing mode and analyzes a fast video without table calibration', async () => {
    const selected = { path: 'C:\\video\\fast.mp4', name: 'fast.mp4', size: 100, mediaUrl: 'ttcut-media://fast' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    const group = screen.getByRole('radiogroup', { name: '处理模式' });
    expect(within(group).getByRole('radio', { name: '标准' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: '快速' }));
    await waitFor(() => expect(window.ttcut.saveSettings).toHaveBeenCalledWith(expect.objectContaining({ analysis_mode: 'fast' })));
    await waitFor(() => expect(within(group).getByRole('radio', { name: '快速' })).toBeChecked());

    fireEvent.click(screen.getByRole('button', { name: '自动剪辑' }));
    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));
    await waitFor(() => expect(window.ttcut.startAnalysis).toHaveBeenCalledWith(expect.objectContaining({
      videoPath: selected.path, calibrationChoice: { method: 'none' }, analysisMode: 'fast',
    })));
    expect(window.ttcut.startAutoCalibration).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '开始分析' })).toBeNull();

    act(() => taskListener?.({ type: 'error', taskId: 'analysis-task-1', code: 'ANALYSIS_CANCELLED', message: 'cancelled' }));
    expect(await screen.findByRole('button', { name: '从电脑选择' })).toBeVisible();
  });

  it('hides the temporary BlurBall threshold controls and uses session defaults', async () => {
    const selected = {
      path: 'C:\\video\\threshold.mp4', name: 'threshold.mp4', size: 100, mediaUrl: 'ttcut-media://threshold',
    };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    expect(screen.queryByRole('heading', { name: '分析精度' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '连续运动' })).toBeNull();
    expect(screen.queryByRole('slider')).toBeNull();
    expect(window.ttcut.saveSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '自动剪辑' }));
    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始分析' }));

    await waitFor(() => expect(window.ttcut.startAnalysis).toHaveBeenCalledWith(expect.objectContaining({
      videoPath: selected.path,
      normalizeVariableFrameRate: false,
    })));
    expect(vi.mocked(window.ttcut.startAnalysis).mock.calls[0]?.[0]).toMatchObject({ analysisMode: 'standard' });
    for (const key of ['rallyRecognitionMethod', 'blurballConfidenceThreshold', 'blurballStage1ConfidenceThreshold', 'blurballStage2ConfidenceThreshold']) {
      expect(vi.mocked(window.ttcut.startAnalysis).mock.calls[0]?.[0]).not.toHaveProperty(key);
    }
  });

  it('defaults VFR normalization to off, persists the choice, and passes it to analysis', async () => {
    const selected = {
      path: 'C:\\video\\vfr.mp4', name: 'vfr.mp4', size: 100, mediaUrl: 'ttcut-media://vfr',
    };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);

    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    const group = screen.getByRole('radiogroup', { name: '重编码为固定帧率' });
    expect(within(group).getByRole('radio', { name: '关闭' })).toBeChecked();
    fireEvent.click(within(group).getByRole('radio', { name: '开启' }));
    await waitFor(() => expect(window.ttcut.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      normalize_variable_frame_rate: true,
    })));

    fireEvent.click(screen.getByRole('button', { name: '自动剪辑' }));
    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始分析' }));
    await waitFor(() => expect(window.ttcut.startAnalysis).toHaveBeenCalledWith(expect.objectContaining({
      videoPath: selected.path,
      normalizeVariableFrameRate: true,
    })));
  });

  it('hides legacy precision and recognition choices', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    expect(screen.queryByRole('radio', { name: '高精' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '落台判定' })).toBeNull();
    expect(screen.queryByRole('radio', { name: '连续运动' })).toBeNull();
  });

  it.each([false, true])('recalibrates an empty result on the original video (normalized: %s)', async (normalized) => {
    const selected = {
      path: 'C:\\video\\empty.mov', name: 'empty.mov', size: 100,
      mediaUrl: 'ttcut-media://empty',
    };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始分析' }));
    act(() => taskListener?.({
      type: 'analysis-result', taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: {
        schema_version: 1, rallies: [], calibration,
        video: metadata(normalized ? 'C:\\cache\\normalized.mp4' : selected.path),
        source_video: metadata(selected.path),
        processing: {
          mode: normalized ? 'normalized_cfr' : 'source_cfr',
          target_fps_ratio: normalized ? '30/1' : null,
          encoder: normalized ? 'libopenh264' : null, warning_code: null,
        },
      },
    }));
    expect(await screen.findByText('没有识别到有效回合')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '重新标定球桌' }));
    expect(screen.getByRole('button', { name: 'Calibration point 1' })).toBeVisible();
    expect(screen.getByRole('button', { name: '重置标定' })).toBeVisible();
    expect(document.querySelector('.video-surface video')).toHaveAttribute('src', selected.mediaUrl);
    fireEvent.click(screen.getByRole('button', { name: '开始分析' }));
    await waitFor(() => expect(window.ttcut.startAnalysis).toHaveBeenLastCalledWith(expect.objectContaining({
      videoPath: selected.path,
      calibrationChoice: { method: 'manual', calibration },
    })));
    expect(window.ttcut.acceptDroppedVideo).not.toHaveBeenCalled();
    expect(selectVideos).toHaveBeenCalledTimes(1);
  });

  it('shows duration tiers and exports a duration criterion for continuous results', async () => {
    const selected = {
      path: 'C:\\video\\continuous.mp4', name: 'continuous.mp4', size: 100,
      mediaUrl: 'ttcut-media://continuous',
    };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始分析' }));
    act(() => taskListener?.({
      type: 'analysis-result',
      taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111',
      calibration,
      data: {
        schema_version: 2,
        video: { ...metadata(selected.path), duration_seconds: 30 },
        rallies: [
          { id: 'rally_001', index: 1, start_time_seconds: 1, end_time_seconds: 4 },
          { id: 'rally_002', index: 2, start_time_seconds: 8, end_time_seconds: 13 },
          { id: 'rally_003', index: 3, start_time_seconds: 18, end_time_seconds: 24 },
        ],
        rally_recognition: {
          method: 'continuous_visibility', start_visible_seconds: 0.2, end_invisible_seconds: 0.5,
        },
        calibration,
      },
    }));

    fireEvent.click(await screen.findByRole('button', { name: /精彩回合/ }));
    expect(screen.getByRole('radiogroup', { name: '时长档位' })).toBeVisible();
    expect(screen.queryByRole('radiogroup', { name: '板数筛选' })).toBeNull();
    fireEvent.click(within(screen.getByRole('radiogroup', { name: '时长档位' }))
      .getByRole('radio', { name: '长相持' }));
    fireEvent.click(screen.getByRole('button', { name: '导出视频' }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledWith(expect.objectContaining({
      analysis_id: '11111111-1111-4111-8111-111111111111',
      selection: expect.objectContaining({
        mode: 'highlight', criterion: { kind: 'duration_tier', tier: 'long_rally' },
      }),
    })));
  });

  it('opens each settings website button through the external-link API', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));
    for (const [name, url] of [
      ['官方网站', 'https://ttcut.vercel.app/'],
      ['GitHub', 'https://github.com/WeiyePlayer/TTcut'],
      ['打赏作者', 'https://ifdian.net/a/weiye'],
    ] as const) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect(window.ttcut.openExternalUrl).toHaveBeenLastCalledWith(url);
    }
  });

  it('replaces release notes with an author-contact QR tooltip', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));

    expect(screen.queryByRole('button', { name: '更新日志' })).toBeNull();
    expect(screen.getByRole('button', { name: '联系作者' })).toBeVisible();
    const tooltip = screen.getByRole('tooltip');
    expect(tooltip).toHaveAttribute('id', 'contact-author-qr');
    expect(within(tooltip).getByText('微信扫码联系作者')).toBeVisible();
    expect(within(tooltip).getByRole('img', { name: '联系作者微信二维码' })).toBeVisible();
  });

  it('does not expose a ball model selector', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '设置' }));

    expect(screen.queryByRole('heading', { name: '球识别模型' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Ball recognition model' })).toBeNull();
    expect(screen.queryByRole('button', { name: /新模型|旧模型|New model|Old model/ })).toBeNull();
  });

  it('keeps the BlurBall flow ready when bootstrap resolves the CPU component', async () => {
    bootstrap.settings.language = 'en';
    bootstrap.components.analysis.acceleration = 'cpu';

    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Choose match videos' })).toBeVisible();
  });

  it('hides the automatic calibration failure notice after three seconds', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '选择比赛视频' });
    vi.useFakeTimers();

    act(() => taskListener?.({
      type: 'error',
      taskId: 'analysis-task',
      code: 'AUTO_CALIBRATION_FAILED',
      message: 'AUTO_CALIBRATION_FAILED',
    }));

    expect(screen.getByRole('status')).toHaveTextContent('自动标定不可靠，请改用手动标定。');
    act(() => vi.advanceTimersByTime(2_999));
    expect(screen.getByRole('status')).toBeVisible();
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('opens multi-task clipping directly without the test confirmation', async () => {
    const videos: SelectedVideo[] = [
      {
        path: 'C:\\video\\first.mp4',
        name: 'first.mp4',
        size: 100,
        mediaUrl: 'ttcut-media://first',
      },
      {
        path: 'C:\\video\\second.mp4',
        name: 'second.mp4',
        size: 200,
        mediaUrl: 'ttcut-media://second',
      },
    ];
    selectVideos.mockResolvedValue(videos);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<App />);
    await screen.findByRole('heading', { name: '选择比赛视频' });

    fireEvent.click(screen.getByRole('button', { name: '从电脑选择' }));

    await screen.findByRole('heading', { name: '多任务剪辑' });
    await waitFor(() => expect(screen.getByText('first.mp4')).toBeVisible());
    expect(confirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(await screen.findByRole('heading', { name: '设置' })).toBeVisible();
    expect(screen.getByText('first.mp4')).not.toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '自动剪辑' }));
    expect(await screen.findByText('first.mp4')).toBeVisible();
    expect(window.ttcut.cancelTask).not.toHaveBeenCalled();
  });

  it('returns to an active single-video process across history and settings', async () => {
    bootstrap.settings.language = 'en';
    selectVideos.mockResolvedValue([{
      path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first',
    }]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    expect(await screen.findByRole('heading', { name: 'Analyzing video' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    expect(await screen.findByRole('heading', { name: 'History' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));
    expect(await screen.findByRole('heading', { name: 'Analyzing video' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(await screen.findByRole('heading', { name: 'Settings' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));
    expect(await screen.findByRole('heading', { name: 'Analyzing video' })).toBeVisible();
    expect(window.ttcut.startAnalysis).toHaveBeenCalledTimes(1);
    expect(window.ttcut.cancelTask).not.toHaveBeenCalled();
  });

  it.each(['hybrid', 'legacy_continuous'] as const)('uses result-specific highlight controls for %s', async (kind) => {
    const selected = { path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: '从电脑选择' }));
    fireEvent.click(await screen.findByRole('button', { name: '开始分析' }));
    await waitFor(() => expect(window.ttcut.startAnalysis).toHaveBeenCalledTimes(1));
    const base = { video: metadata(selected.path), calibration,
      rallies: [{ id: 'rally_001', index: 1, start_time_seconds: 1, end_time_seconds: 5 }] };
    const data = analysisResultSchema.parse(kind === 'hybrid' ? {
      ...base, schema_version: 3, rally_recognition: hybridProvenance, excluded_fragments: [],
      bounce_times_seconds: [1, 2, 3, 4], rallies: [{ ...base.rallies[0], bounce_count: 4 }],
    } : { ...base, schema_version: 2, rally_recognition: {
      method: 'continuous_visibility', start_visible_seconds: .2, end_invisible_seconds: .5,
    } });
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111', calibration, data }));
    fireEvent.click(await screen.findByRole('button', { name: /精彩回合/ }));
    if (kind === 'hybrid') {
      expect(screen.queryByRole('radio', { name: '短回合' })).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: '> 3' }));
    } else {
      expect(screen.queryByRole('radio', { name: '> 3' })).toBeNull();
      fireEvent.click(screen.getByRole('radio', { name: '短回合' }));
      expect(data).not.toHaveProperty('bounce_times_seconds');
    }
    fireEvent.click(screen.getByRole('button', { name: '导出视频' }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledWith(expect.objectContaining({
      selection: expect.objectContaining({ criterion: kind === 'hybrid'
        ? { kind: 'bounce_count', threshold: 3 } : { kind: 'duration_tier', tier: 'short_rally' } }),
    })));
  });

  it('restores mode selection when analysis finishes while another page is open', async () => {
    bootstrap.settings.language = 'en';
    const selected = {
      path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first',
    };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    await screen.findByRole('heading', { name: 'Analyzing video' });
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));

    act(() => taskListener?.({
      type: 'analysis-result',
      taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111',
      calibration,
      data: {
        schema_version: 1,
        video: metadata(selected.path),
        rallies: [{ id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 }],
        calibration,
      },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));

    expect(await screen.findByRole('heading', { name: 'Choose a cutting mode' })).toBeVisible();
  });

  it('returns to active cutting and keeps the result after export completes', async () => {
    bootstrap.settings.language = 'en';
    const selected = {
      path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first',
    };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({
      type: 'analysis-result',
      taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111',
      calibration,
      data: {
        schema_version: 1,
        video: metadata(selected.path),
        rallies: [{ id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 }],
        calibration,
      },
    }));
    fireEvent.click(await screen.findByRole('button', { name: EXPORT_BUTTON }));
    expect(await screen.findByRole('heading', { name: 'Preparing' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));
    expect(await screen.findByRole('heading', { name: 'Preparing' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    act(() => taskListener?.({
      type: 'export-result',
      taskId: 'export-task-1',
      data: {
        taskId: 'export-task-1',
        analysisId: '11111111-1111-4111-8111-111111111111',
        outputPath: 'C:\\video\\first_TTcut.mp4',
        outputName: 'first_TTcut.mp4',
        mediaUrl: 'ttcut-media://output',
        timing: {
          targetSeconds: 100,
          actualSeconds: 100.05,
          driftSeconds: 0.05,
          allowedDriftSeconds: 0.1,
          segmentCount: 1,
        },
      },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));
    expect(await screen.findByRole('heading', { name: 'Export complete' })).toBeVisible();
  });

  it('shows the requested artifact and its specific failure without claiming XML also failed', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path),
        rallies: [{ id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 }] } }));
    fireEvent.click(await screen.findByRole('button', { name: EXPORT_BUTTON }));
    await screen.findByRole('heading', { name: 'Preparing' });
    act(() => taskListener?.({ type: 'error', taskId: 'export-task-1', code: 'CUSTOM_ARTIFACT_EXPORT_FAILED', message: 'failed',
      artifacts: { requestedOutputs: { rallyVideos: true, premiereXml: false },
        failedRallies: [{ rallyIndex: 1, code: 'VIDEO_UNREADABLE', message: 'VIDEO_UNREADABLE' }], xmlFailure: null } }));
    expect(await screen.findByText('Rally video export failed.')).toBeVisible();
    expect(screen.getByText('The video is unreadable or damaged. Check the file and choose it again.')).toBeVisible();
    expect(screen.queryByText(/Neither rally videos nor XML/)).toBeNull();
    expect(screen.queryByText('Export XML')).toBeNull();
  });

  it('does not restore an active export after cancellation arrived before its task ID', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    let reply!: (taskId: string) => void;
    vi.mocked(window.ttcut.startExport).mockReturnValue(new Promise<string>((resolve) => { reply = resolve; }));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path), rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 },
      ] } }));
    fireEvent.click(await screen.findByRole('button', { name: EXPORT_BUTTON }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledOnce());
    act(() => taskListener?.({ type: 'error', taskId: 'export-task-1', code: 'EXPORT_CANCELLED', message: 'cancelled' }));
    expect(await screen.findByRole('button', { name: 'Back to videos' })).toBeVisible();
    await act(async () => { reply('export-task-1'); });
    expect(screen.getByRole('button', { name: 'Back to videos' })).toBeVisible();
  });

  it('keeps source-time exclusions out of the initial custom export ranges', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    const data = analysisResultSchema.parse({ schema_version: 3, video: metadata(selected.path), calibration,
      rally_recognition: sourceTimeProvenance,
      rallies: [
        { id: 'rally_001', index: 1, bounce_count: 2, start_time_seconds: 1, end_time_seconds: 4 },
        { id: 'rally_002', index: 2, bounce_count: 2, start_time_seconds: 6, end_time_seconds: 8 },
      ],
      bounce_times_seconds: [1.5, 3, 6.5, 7.5],
      excluded_fragments: [{ start_time_seconds: 4.5, end_time_seconds: 5.5, evidence: [{ reason: 'observed_pause' }] }],
    });
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111', calibration, data }));
    expect(window.ttcut.reportCustomEditor).not.toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111');
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    // The draft is now held in this window, so the CLI keeps off it.
    await waitFor(() => expect(window.ttcut.reportCustomEditor).toHaveBeenLastCalledWith('11111111-1111-4111-8111-111111111111'));
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledWith(expect.objectContaining({
      selection: { mode: 'custom', segments: [
        expect.objectContaining({ rally_id: 'rally_001', start_time_seconds: 0, end_time_seconds: 4.5 }),
        expect.objectContaining({ rally_id: 'rally_002', start_time_seconds: 5.5, end_time_seconds: 9 }),
      ] },
    })));
  });

  it('returns invalid custom ranges to the editor so they can be adjusted', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    vi.mocked(window.ttcut.startExport).mockRejectedValue(new Error('INVALID_CUSTOM_SEGMENTS'));
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path), rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 },
      ] } }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    expect(await screen.findByText(/shorter than one frame/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByRole('region', { name: 'Custom cut timeline' })).toBeVisible();
  });

  it('explains a start-time unwritable output rejection from the custom editor', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    vi.mocked(window.ttcut.startExport).mockRejectedValue(
      new Error("Error invoking remote method 'export:start': Error: OUTPUT_DIRECTORY_UNWRITABLE"),
    );
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path), rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 },
      ] } }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    expect(await screen.findByText(/Neither the source video folder nor Movies\/TTcut/)).toBeVisible();
  });

  it('exports current custom ranges when draft persistence fails after the CFR cache disappears', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path), rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 },
      ] } }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Resize clip end 1' }), { key: 'ArrowLeft' });
    const currentEnd = Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'));
    vi.mocked(window.ttcut.saveCustomEditorDraft).mockRejectedValue(new Error('HISTORY_PROCESSING_MEDIA_MISSING'));
    openExportOptions();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export XML' }));
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledWith(expect.objectContaining({
      selection: { mode: 'custom', segments: [expect.objectContaining({ start_time_seconds: 0, end_time_seconds: currentEnd })] },
      outputs: { combined_video: false, rally_videos: false, premiere_xml: true },
    })));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save custom edits. Please retry before closing this page.');
    act(() => taskListener?.({ type: 'error', taskId: 'export-task-1', code: 'EXPORT_CANCELLED', message: 'EXPORT_CANCELLED' }));
    expect(await screen.findByRole('region', { name: 'Custom cut timeline' })).toBeVisible();
    expect(screen.getByRole('slider', { name: 'Resize clip end 1' })).toHaveAttribute('aria-valuenow', String(currentEnd));
    expect(screen.getByRole('alert')).toHaveTextContent('Could not save custom edits. Please retry before closing this page.');
    vi.mocked(window.ttcut.saveCustomEditorDraft).mockResolvedValue(undefined);
    fireEvent.click(within(screen.getByRole('alert')).getByRole('button'));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(window.ttcut.saveCustomEditorDraft).toHaveBeenLastCalledWith('11111111-1111-4111-8111-111111111111',
      expect.objectContaining({ clips: [expect.objectContaining({ end: currentEnd })] }));
  });

  it('exports XML without loading fonts or drawing scoreboard images when the scoreboard is enabled', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path), rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 },
      ] } }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
    openExportOptions();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export XML' }));
    const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    const load = vi.fn().mockRejectedValue(new Error('FONT_LOAD_FAILED'));
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } });
    const draw = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => { throw new Error('CANVAS_FAILED'); });
    try {
      fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
      await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledTimes(1));
      const request = vi.mocked(window.ttcut.startExport).mock.calls[0]![0];
      expect(request.outputs).toEqual({ combined_video: false, rally_videos: false, premiere_xml: true });
      expect(request.scoreboard).toBeUndefined();
      expect(load).not.toHaveBeenCalled();
      expect(draw).not.toHaveBeenCalled();
    } finally {
      if (fonts) Object.defineProperty(document, 'fonts', fonts);
      else Reflect.deleteProperty(document, 'fonts');
    }
  });

  it.each(['font', 'canvas'] as const)('preserves XML and both requested outputs when scoreboard %s preparation fails', async (failure) => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path), rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 },
      ] } }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
    openExportOptions();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export rally videos' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export XML' }));
    const fonts = Object.getOwnPropertyDescriptor(document, 'fonts');
    const load = failure === 'font' ? vi.fn().mockRejectedValue(new Error('FONT_LOAD_FAILED')) : vi.fn().mockResolvedValue([]);
    if (failure === 'canvas') vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => { throw new Error('CANVAS_FAILED'); });
    Object.defineProperty(document, 'fonts', { configurable: true, value: { load } });
    const draw = vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockImplementation(() => { throw new Error('CANVAS_FAILED'); });
    try {
      fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
      await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledTimes(1));
      const request = vi.mocked(window.ttcut.startExport).mock.calls[0]![0];
      expect(request.outputs).toEqual({ combined_video: false, rally_videos: true, premiere_xml: true });
      expect(request.scoreboard?.scores).toEqual([expect.objectContaining({ clip_id: 'rally_001', image_error: 'SCOREBOARD_RENDER_FAILED' })]);
      expect(request.scoreboard?.scores[0]).not.toHaveProperty('image_data');
      expect(load).toHaveBeenCalledOnce();
      expect(draw).not.toHaveBeenCalled();
    } finally {
      if (fonts) Object.defineProperty(document, 'fonts', fonts);
      else Reflect.deleteProperty(document, 'fonts');
    }
  });

  it.each(['classic', 'classic-orange', 'classic-green', 'red-blue'] as const)('exports %s scoreboard names through the canvas text renderer after a settings change', async (style) => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(),
      fillRect: vi.fn(), strokeRect: vi.fn(), fillText: vi.fn(),
      roundRect: vi.fn(), save: vi.fn(), restore: vi.fn(), clip: vi.fn(), createLinearGradient: () => ({ addColorStop: vi.fn() }),
      measureText: (value: string) => ({ width: value.length * 10 }),
    } as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/png;base64,AA==');
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({
      type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111',
      calibration,
      data: { schema_version: 1, video: metadata(selected.path),
        rallies: [{ id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 2 }], calibration },
    }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Scoreboard' }));
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const selector = screen.getByRole('radiogroup', { name: 'Scoreboard style' });
    expect(selector.querySelectorAll('.scoreboard-style-preview')).toHaveLength(4);
    const name = { classic: 'Classic', 'classic-orange': 'Orange', 'classic-green': 'Green', 'red-blue': 'Red & blue' }[style];
    fireEvent.click(within(selector).getByRole('radio', { name }));
    await waitFor(() => expect(within(selector).getByRole('radio', { name })).toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));
    expect(document.querySelector(`.custom-scoreboard.is-${style}`)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledTimes(1));
    const request = vi.mocked(window.ttcut.startExport).mock.calls[0]![0];
    expect(request.scoreboard?.style).toBe(style);
    expect(request.scoreboard?.scores).toEqual([{ clip_id: 'rally_001', left: 0, right: 0, left_games: 0, right_games: 0, image_data: 'data:image/png;base64,AA==' }]);
  });

  it('preserves custom edits on export cancellation and back, and resets only after confirmation', async () => {
    bootstrap.settings.language = 'en';
    const selected = {
      path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first',
    };
    selectVideos.mockResolvedValue([selected]);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      setTransform: vi.fn(), clearRect: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), fillText: vi.fn(),
    } as unknown as CanvasRenderingContext2D);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({
      type: 'analysis-result',
      taskId: 'analysis-task-1',
      analysisId: '11111111-1111-4111-8111-111111111111',
      calibration,
      data: {
        schema_version: 1,
        video: metadata(selected.path),
        rallies: [
          { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 2 },
          { id: 'rally_002', index: 2, bounce_count: 6, start_time_seconds: 6, end_time_seconds: 7 },
        ],
        calibration,
      },
    }));

    expect(document.querySelector('.mode-card-navigate .mode-card-chevron')).not.toBeNull();
    expect(document.querySelector('.mode-card-navigate .radio-dot')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    expect(screen.getByRole('region', { name: 'Custom cut timeline' })).toBeVisible();
    expect(document.querySelector('.custom-workspace-shell')).not.toBeNull();
    expect(document.querySelector('.custom-workspace')).not.toBeNull();
    const monitor = document.querySelector('.custom-monitor video') as HTMLVideoElement;
    expect(monitor.controls).toBe(false);
    Object.defineProperty(monitor, 'readyState', { configurable: true, value: 2 });
    Object.defineProperty(monitor, 'paused', { configurable: true, value: true });
    fireEvent.click(monitor);
    expect(play).toHaveBeenCalledTimes(1);
    Object.defineProperty(monitor, 'paused', { configurable: true, value: false });
    fireEvent.click(monitor);
    expect(pause).toHaveBeenCalledTimes(1);
    play.mockClear();
    pause.mockClear();
    Object.defineProperty(monitor, 'paused', { configurable: true, value: true });
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(play).toHaveBeenCalledTimes(1);
    Object.defineProperty(monitor, 'paused', { configurable: true, value: false });
    fireEvent.keyDown(window, { key: ' ', code: 'Space' });
    expect(pause).toHaveBeenCalledTimes(1);

    const viewport = document.querySelector('.timeline-viewport') as HTMLDivElement;
    const track = document.querySelector('.timeline-track') as HTMLDivElement;
    expect(track).not.toBeNull();
    const trackWindow = document.querySelector('.timeline-track-window') as HTMLDivElement;
    expect(trackWindow).not.toBeNull();
    expect(document.querySelector('.custom-rally-table thead')).toBeNull();
    expect(document.querySelector('.timeline-toolbar')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add rally' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Delete rally' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Add rally' }));
    expect(screen.getByRole('button', { name: 'Add rally' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.contextMenu(document.querySelector('.custom-workspace')!);
    expect(screen.getByRole('button', { name: 'Add rally' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(screen.getByRole('table')).getAllByText(/^\d{2}:\d{2}\.\d$/)).toHaveLength(4);
    expect(screen.getAllByText(/^\d+\.\ds$/)).toHaveLength(2);
    const zoomBefore = Number(viewport.dataset.zoom);
    fireEvent.wheel(trackWindow, { ctrlKey: true, deltaY: -120, clientX: 0.5 });
    expect(Number(viewport.dataset.zoom)).toBeGreaterThan(zoomBefore);
    fireEvent.wheel(trackWindow, { ctrlKey: true, deltaY: 120, clientX: 0.5 });
    expect(Number(viewport.dataset.zoom)).toBeCloseTo(zoomBefore, 5);
    viewport.scrollLeft = 0.25;
    fireEvent.scroll(viewport);
    expect(track.style.transform).toBe('translateX(0px)');
    viewport.scrollLeft = 0;
    fireEvent.scroll(viewport);
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue({
      x: 0, y: 0, left: 0, top: 0, right: 1, bottom: 78, width: 1, height: 78, toJSON: () => ({}),
    });
    const playhead = screen.getByRole('slider', { name: 'Custom cut timeline' });
    Object.defineProperty(playhead, 'setPointerCapture', { configurable: true, value: vi.fn() });
    fireEvent.pointerDown(playhead, { pointerId: 7, clientX: 0.2 });
    fireEvent.pointerMove(playhead, { pointerId: 7, clientX: 0.6 });
    expect(monitor.currentTime).toBeGreaterThan(0);
    expect(Number(playhead.getAttribute('aria-valuenow'))).toBeCloseTo(monitor.currentTime, 4);
    fireEvent.pointerUp(playhead, { pointerId: 7, clientX: 0.6 });
    Object.defineProperty(monitor, 'paused', { configurable: true, value: true });
    playhead.focus();
    fireEvent.keyDown(playhead, { key: ' ', code: 'Space' });
    expect(play).toHaveBeenCalledTimes(2);

    expect(screen.queryByRole('button', { name: 'Preview' })).toBeNull();
    expect(document.querySelectorAll('.timeline-clip')).toHaveLength(2);
    const shortClip = document.querySelector('.timeline-clip') as HTMLDivElement;
    expect(shortClip.style.width).toBe('1px');
    expect(shortClip.querySelectorAll('.clip-boundary-marker')).toHaveLength(0);
    const shortStartHandle = screen.getByRole('slider', { name: 'Resize clip start 1' });
    const shortEndHandle = screen.getByRole('slider', { name: 'Resize clip end 1' });
    const clipWidth = Number.parseFloat(shortClip.style.width);
    const startRight = Number.parseFloat(shortStartHandle.style.left) + Number.parseFloat(shortStartHandle.style.width);
    const endLeft = clipWidth - Number.parseFloat(shortEndHandle.style.right) - Number.parseFloat(shortEndHandle.style.width);
    expect(startRight).toBeCloseTo(endLeft, 5);
    Object.defineProperty(shortStartHandle, 'setPointerCapture', { configurable: true, value: vi.fn() });
    Object.defineProperty(shortEndHandle, 'setPointerCapture', { configurable: true, value: vi.fn() });
    fireEvent.pointerDown(shortStartHandle, { pointerId: 81, clientX: 0 });
    expect(document.querySelector('.resize-feedback')).toHaveAttribute('data-edge', 'start');
    fireEvent.pointerUp(shortStartHandle, { pointerId: 81, clientX: 0 });
    fireEvent.pointerDown(shortEndHandle, { pointerId: 82, clientX: 1 });
    // These clips touch: pressing alone must wait for a drag direction.
    expect(document.querySelector('.resize-feedback')).toBeNull();
    fireEvent.pointerUp(shortEndHandle, { pointerId: 82, clientX: 1 });
    const rallyCheckboxes = screen.getAllByRole('checkbox', { name: /Rally/ });
    expect(rallyCheckboxes).toHaveLength(2);
    expect(rallyCheckboxes.every((input) => (input as HTMLInputElement).checked)).toBe(true);
    expect(rallyCheckboxes.every((input) => input.closest('label')?.classList.contains('rally-checkbox'))).toBe(true);
    expect(rallyCheckboxes.every((input) => input.closest('label')?.querySelector('.export-checkbox-gloss') === null)).toBe(true);

    fireEvent.click(screen.getByRole('checkbox', { name: 'Rally 2' }));
    expect(document.querySelectorAll('.timeline-clip')).toHaveLength(1);
    const endHandle = screen.getByRole('slider', { name: 'Resize clip end 1' });
    const defaultEnd = Number(endHandle.getAttribute('aria-valuenow'));
    fireEvent.keyDown(endHandle, { key: 'ArrowLeft' });
    const editedEnd = Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'));
    expect(editedEnd).toBeLessThan(defaultEnd);

    Object.defineProperty(endHandle, 'setPointerCapture', { configurable: true, value: vi.fn() });
    fireEvent.pointerDown(endHandle, { pointerId: 8, clientX: 10 });
    fireEvent.pointerMove(endHandle, { pointerId: 8, clientX: 9.9 });
    expect(screen.getByText('-1.00 s')).toBeVisible();
    fireEvent.pointerUp(endHandle, { pointerId: 8, clientX: 9.9 });
    expect(screen.queryByText('-1.00 s')).toBeNull();
    const draggedEnd = Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'));
    expect(draggedEnd).toBeLessThan(editedEnd);

    const startCutting = screen.getByRole('button', { name: EXPORT_BUTTON });
    openExportOptions();
    const exportLauncher = screen.getByRole('button', { name: 'Export options' });
    const rallyVideos = screen.getByRole('checkbox', { name: 'Export rally videos' });
    const premiereXml = screen.getByRole('checkbox', { name: 'Export XML' });
    fireEvent.click(rallyVideos);
    expect(exportLauncher).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(rallyVideos);
    fireEvent.blur(rallyVideos, { relatedTarget: premiereXml });
    expect(exportLauncher).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(rallyVideos);
    fireEvent.click(premiereXml);
    expect(rallyVideos.closest('label')).toHaveClass('export-checkbox');
    expect(premiereXml.closest('label')).toHaveClass('export-checkbox');
    expect(rallyVideos.closest('label')?.querySelector('svg')).toBeNull();
    expect(premiereXml.closest('label')?.querySelector('svg')).toBeNull();
    fireEvent.click(startCutting);
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledWith(expect.objectContaining({
      selection: {
        mode: 'custom',
        segments: [{ clip_id: 'rally_001', source: 'detected', rally_id: 'rally_001', display_index: 1, start_time_seconds: 0, end_time_seconds: draggedEnd }],
      },
      outputs: { combined_video: false, rally_videos: true, premiere_xml: true },
    })));
    act(() => taskListener?.({
      type: 'error', taskId: 'export-task-1', code: 'EXPORT_CANCELLED', message: 'EXPORT_CANCELLED',
    }));
    expect(await screen.findByRole('region', { name: 'Custom cut timeline' })).toBeVisible();
    expect(Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'))).toBe(draggedEnd);
    openExportOptions();
    expect(screen.getByRole('checkbox', { name: 'Export rally videos' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Export XML' })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Undo clip edit' }));
    expect(Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'))).toBe(editedEnd);
    fireEvent.click(screen.getByRole('button', { name: 'Redo clip edit' }));
    expect(Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'))).toBe(draggedEnd);
    openExportOptions();
    expect(screen.getByRole('checkbox', { name: 'Export XML' })).toBeChecked();

    fireEvent.click(screen.getByRole('button', { name: 'Back to modes' }));
    expect(await screen.findByRole('heading', { name: 'Choose a cutting mode' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /Custom/ }));
    expect(Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'))).toBe(draggedEnd);
    expect(screen.getByRole('checkbox', { name: 'Rally 2' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset edits' }));
    expect(screen.getByRole('dialog', { name: 'Reset edits' })).toHaveTextContent('Reset the changes on this page?');
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'))).toBe(draggedEnd);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset edits' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reset edits' }));
    expect(Number(screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow'))).toBe(defaultEnd);
    expect(screen.getAllByRole('checkbox', { name: /Rally/ }).every((input) => (input as HTMLInputElement).checked)).toBe(true);
    expect(screen.getByRole('button', { name: 'Undo clip edit' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Redo clip edit' })).toBeDisabled();
    await waitFor(() => expect(window.ttcut.saveCustomEditorDraft).toHaveBeenLastCalledWith(
      '11111111-1111-4111-8111-111111111111', expect.objectContaining({ clips: expect.arrayContaining([
        expect.objectContaining({ sourceRallyId: 'rally_001', end: defaultEnd, selected: true }),
        expect.objectContaining({ sourceRallyId: 'rally_002', selected: true }),
      ]) }),
    ));
  });

  it('restores saved edits when a new App instance opens the history record', async () => {
    bootstrap.settings.language = 'en';
    const id = '11111111-1111-4111-8111-111111111111';
    const selected = { path: 'C:/video/match.mp4', name: 'match.mp4', size: 100, mediaUrl: 'ttcut-media://match' };
    const analysis = analysisResultSchema.parse({ schema_version: 1, video: metadata(selected.path), rallies: [
      { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 2 },
      { id: 'rally_002', index: 2, bounce_count: 6, start_time_seconds: 6, end_time_seconds: 7 },
    ] });
    let saved: CustomEditorDraft | undefined;
    vi.mocked(window.ttcut.saveCustomEditorDraft).mockImplementation(async (_id, draft) => { saved = structuredClone(draft); });
    window.ttcut.openHistory = vi.fn(async () => ({ analysisId: id, video: selected, analysis, calibration,
      ...(saved ? { customEditorDraft: structuredClone(saved) } : {}) }));
    vi.mocked(window.ttcut.listHistory).mockResolvedValue([{ schema_version: 1, id, analyzed_at: '2026-09-27',
      video_name: selected.name, rally_count: 2, duration_seconds: 10, cover_url: null, source_status: 'available',
      completion_kind: 'analysis', output_path: null }]);
    const openEditor = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'History' }));
      fireEvent.click((await screen.findByText('match.mp4')).closest('button')!);
      fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    };
    render(<App />);
    await openEditor();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Rally 2' }));
    fireEvent.keyDown(screen.getByRole('slider', { name: 'Resize clip end 1' }), { key: 'ArrowLeft' });
    const editedEnd = screen.getByRole('slider', { name: 'Resize clip end 1' }).getAttribute('aria-valuenow');
    fireEvent.click(screen.getByRole('button', { name: 'Sequential playback' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rally playback' }));
    openExportOptions();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export XML' }));
    await waitFor(() => expect(saved?.outputs.premiere_xml).toBe(true));
    cleanup();
    render(<App />);
    await openEditor();
    expect(screen.getByRole('slider', { name: 'Resize clip end 1' })).toHaveAttribute('aria-valuenow', editedEnd);
    expect(screen.getByRole('checkbox', { name: 'Rally 2' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Loop playback' })).toBeVisible();
    openExportOptions();
    expect(screen.getByRole('checkbox', { name: 'Export XML' })).toBeChecked();
  });

  it('attempts XML and allows deselecting video when restored outputs include unavailable media', async () => {
    bootstrap.settings.language = 'en';
    const id = '11111111-1111-4111-8111-111111111111';
    const selected = { path: 'C:/video/match.mp4', name: 'match.mp4', size: 100, mediaUrl: 'ttcut-media://match' };
    const analysis = analysisResultSchema.parse({ schema_version: 1, video: metadata(selected.path), rallies: [
      { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 2 },
    ] });
    let saved: CustomEditorDraft | undefined;
    vi.mocked(window.ttcut.saveCustomEditorDraft).mockImplementation(async (_id, draft) => { saved = structuredClone(draft); });
    window.ttcut.openHistory = vi.fn(async () => ({ analysisId: id, video: selected, analysis, calibration,
      ...(saved ? { customEditorDraft: structuredClone(saved) } : {}) }));
    vi.mocked(window.ttcut.listHistory).mockResolvedValue([{ schema_version: 1, id, analyzed_at: '2026-09-27',
      video_name: selected.name, rally_count: 1, duration_seconds: 10, cover_url: null, source_status: 'available',
      completion_kind: 'analysis', output_path: null }]);
    const openEditor = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'History' }));
      fireEvent.click((await screen.findByText('match.mp4')).closest('button')!);
      fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    };
    render(<App />);
    await openEditor();
    openExportOptions();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export rally videos' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export XML' }));
    await waitFor(() => expect(saved?.outputs).toMatchObject({ rally_videos: true, premiere_xml: true }));
    cleanup();
    bootstrap.components.media.available = false;
    render(<App />);
    await openEditor();
    openExportOptions();
    const video = screen.getByRole('checkbox', { name: 'Export rally videos' });
    expect(video).toBeChecked();
    expect(video).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledWith(expect.objectContaining({
      outputs: { combined_video: false, rally_videos: true, premiere_xml: true },
    })));
    act(() => taskListener?.({ type: 'error', taskId: 'export-task-1', code: 'EXPORT_CANCELLED', message: 'EXPORT_CANCELLED' }));
    openExportOptions();
    expect(await screen.findByRole('checkbox', { name: 'Export rally videos' })).toBeEnabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Export rally videos' }));
    expect(screen.getByRole('checkbox', { name: 'Export rally videos' })).not.toBeChecked();
  });

  it('retains playback mode within a custom draft when reentering the editor', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({
      type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: metadata(selected.path), calibration, rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 2 },
      ] },
    }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    expect(screen.getByRole('button', { name: 'Sequential playback' })).not.toHaveAttribute('aria-pressed');
    fireEvent.click(screen.getByRole('button', { name: 'Sequential playback' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rally playback' }));
    expect(screen.getByRole('button', { name: 'Loop playback' })).not.toHaveAttribute('aria-pressed');
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));
    expect(screen.getByRole('button', { name: 'Loop playback' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: EXPORT_BUTTON }));
    await waitFor(() => expect(window.ttcut.startExport).toHaveBeenCalledTimes(1));
    act(() => taskListener?.({ type: 'error', taskId: 'export-task-1', code: 'EXPORT_CANCELLED', message: 'EXPORT_CANCELLED' }));
    expect(await screen.findByRole('button', { name: 'Loop playback' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back to modes' }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    expect(screen.getByRole('button', { name: 'Loop playback' })).toBeVisible();
  });

  it('resets custom edits with the before and after rally settings changed meanwhile', async () => {
    bootstrap.settings.language = 'en';
    const selected = { path: 'C:\\video\\first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    act(() => taskListener?.({
      type: 'analysis-result', taskId: 'analysis-task-1', analysisId: '11111111-1111-4111-8111-111111111111', calibration,
      data: { schema_version: 1, video: { ...metadata(selected.path), duration_seconds: 30 }, calibration, rallies: [
        { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 10, end_time_seconds: 12 },
      ] },
    }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    const edge = (name: string) => Number(screen.getByRole('slider', { name }).getAttribute('aria-valuenow'));
    // Medium before (2.5 s), short after (1 s) plus the 1 s bounce tail.
    expect(edge('Resize clip start 1')).toBe(7.5);
    expect(edge('Resize clip end 1')).toBe(14);

    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'Before rally' })).getByRole('radio', { name: 'Long' }));
    fireEvent.click(within(screen.getByRole('radiogroup', { name: 'After rally' })).getByRole('radio', { name: 'Long' }));
    await waitFor(() => expect(window.ttcut.saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      pre_roll_seconds: 5, post_roll_seconds: 4,
    })));
    fireEvent.click(screen.getByRole('button', { name: 'Auto Cut' }));
    // The open draft keeps its clips until the user resets it.
    expect(edge('Resize clip start 1')).toBe(7.5);
    expect(edge('Resize clip end 1')).toBe(14);

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset edits' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Reset edits' }));
    expect(edge('Resize clip start 1')).toBe(5);
    expect(edge('Resize clip end 1')).toBe(17);
  });

  it('keeps the export support prompt visible across pages until it is rejected', async () => {
    render(<App />);
    await screen.findByRole('heading', { name: '选择比赛视频' });

    act(() => taskListener?.({
      type: 'export-result',
      taskId: 'export-task-1',
      data: {
        taskId: 'export-task-1',
        analysisId: '11111111-1111-4111-8111-111111111111',
        outputPath: 'C:\\video\\first_TTcut.mp4',
        outputName: 'first_TTcut.mp4',
        mediaUrl: 'ttcut-media://output',
        timing: {
          targetSeconds: 100,
          actualSeconds: 102.128,
          driftSeconds: 2.128,
          allowedDriftSeconds: 3.4,
          segmentCount: 73,
        },
      },
    }));

    expect(await screen.findByRole('status')).toHaveTextContent('+2.13');
    const prompt = await screen.findByRole('region', { name: '使用与赞助提示' });
    expect(within(prompt).getByText((_content, element) => element?.textContent === (
      '如果使用中遇到问题请联系作者。\n\n如果软件对您有帮助希望可以赞助我，感谢'
    ))).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '设置' }));
    expect(prompt).toBeVisible();

    fireEvent.click(within(prompt).getByRole('button', { name: '前往赞助' }));
    expect(window.ttcut.openExternalUrl).toHaveBeenCalledWith('https://ifdian.net/a/weiye');

    fireEvent.click(within(prompt).getByRole('button', { name: '拒绝' }));
    expect(screen.queryByRole('region', { name: '使用与赞助提示' })).toBeNull();
  });

  it('honors the adjacent thirty-day rejection option on later exports', async () => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now);
    render(<App />);
    await screen.findByRole('heading', { name: '选择比赛视频' });

    const finishExport = () => act(() => taskListener?.({
      type: 'export-result',
      taskId: 'export-task-1',
      data: {
        taskId: 'export-task-1',
        analysisId: '11111111-1111-4111-8111-111111111111',
        outputPath: 'C:\\video\\first_TTcut.mp4',
        outputName: 'first_TTcut.mp4',
        mediaUrl: 'ttcut-media://output',
        timing: {
          targetSeconds: 100,
          actualSeconds: 100.05,
          driftSeconds: 0.05,
          allowedDriftSeconds: 0.1,
          segmentCount: 1,
        },
      },
    }));

    finishExport();
    const prompt = await screen.findByRole('region', { name: '使用与赞助提示' });
    fireEvent.click(within(prompt).getByRole('button', { name: '更多拒绝选项' }));
    fireEvent.click(screen.getByRole('menuitem', { name: '30天内不再显示' }));

    expect(window.localStorage.getItem(SUPPORT_PROMPT_SNOOZE_STORAGE_KEY)).toBe(String(now + SUPPORT_PROMPT_SNOOZE_MS));
    expect(screen.queryByRole('region', { name: '使用与赞助提示' })).toBeNull();

    finishExport();
    expect(screen.queryByRole('region', { name: '使用与赞助提示' })).toBeNull();
  });

  it('shows a successful export page with warning details and a logs action', async () => {
    bootstrap.settings.language = 'en';
    render(<App />);
    await screen.findByRole('heading', { name: 'Choose match videos' });

    act(() => taskListener?.({
      type: 'export-result',
      taskId: 'export-task-1',
      data: {
        taskId: 'export-task-1',
        analysisId: '11111111-1111-4111-8111-111111111111',
        outputPath: 'C:\\video\\first_TTcut.mp4',
        outputName: 'first_TTcut.mp4',
        mediaUrl: 'ttcut-media://output',
        timing: {
          targetSeconds: 100,
          actualSeconds: 102.128,
          driftSeconds: 2.128,
          allowedDriftSeconds: 0.1,
          segmentCount: 1,
        },
        warning: {
          code: 'EXPORT_DURATION_MISMATCH',
          message: 'EXPORT_DURATION_MISMATCH: target=100 actual=102.128',
        },
      },
    }));

    expect(await screen.findByRole('heading', { name: 'Export complete' })).toBeVisible();
    expect(screen.getByLabelText('C:\\video\\first_TTcut.mp4')).toBeVisible();
    expect(screen.getByText('The video was exported with a processing warning')).toBeVisible();
    expect(screen.getByText('EXPORT_DURATION_MISMATCH')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Open logs folder' }));
    expect(window.ttcut.revealLogs).toHaveBeenCalledTimes(1);
  });

  it('saves a draft only after the clips or editor settings actually change', async () => {
    bootstrap.settings.language = 'en';
    const id = '11111111-1111-4111-8111-111111111111';
    const selected = { path: 'C:/video/first.mp4', name: 'first.mp4', size: 100, mediaUrl: 'ttcut-media://first' };
    const analysis = analysisResultSchema.parse({ schema_version: 1, video: metadata(selected.path), rallies: [
      { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 5 },
      { id: 'rally_002', index: 2, bounce_count: 6, start_time_seconds: 8, end_time_seconds: 12 },
    ] });
    selectVideos.mockResolvedValue([selected]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'From computer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start analysis' }));
    await act(async () => { await Promise.resolve(); });
    act(() => taskListener?.({ type: 'analysis-result', taskId: 'analysis-task-1', analysisId: id, calibration, data: analysis }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    expect(await screen.findByRole('region', { name: 'Custom cut timeline' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Back to modes' }));
    fireEvent.click(await screen.findByRole('button', { name: /Custom/ }));
    await act(async () => { await Promise.resolve(); });
    expect(window.ttcut.saveCustomEditorDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Rally 2' }));
    await waitFor(() => expect(window.ttcut.saveCustomEditorDraft).toHaveBeenCalledTimes(1));
    expect(window.ttcut.saveCustomEditorDraft).toHaveBeenLastCalledWith(id, expect.objectContaining({
      clips: expect.arrayContaining([expect.objectContaining({ sourceRallyId: 'rally_002', selected: false })]),
    }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Rally 2' }));
    await waitFor(() => expect(window.ttcut.saveCustomEditorDraft).toHaveBeenCalledTimes(2));
  });

  it('groups history versions without growing the card and opens a stored draft without rewriting it', async () => {
    bootstrap.settings.language = 'en';
    const draftId = '11111111-1111-4111-8111-111111111111';
    const latestId = '22222222-2222-4222-8222-222222222222';
    const selected = { path: 'C:/video/match.mp4', name: 'match.mp4', size: 100, mediaUrl: 'ttcut-media://match' };
    const analysis = analysisResultSchema.parse({ schema_version: 1, video: metadata(selected.path), rallies: [
      { id: 'rally_001', index: 1, bounce_count: 5, start_time_seconds: 1, end_time_seconds: 2 },
      { id: 'rally_002', index: 2, bounce_count: 6, start_time_seconds: 6, end_time_seconds: 7 },
    ] });
    // A stored scoreboard outside this frame is fitted on open; that is not an edit.
    const draft: CustomEditorDraft = { schema_version: 1, playbackMode: 'loop',
      scoreboard: { enabled: true, x: 0.99, y: 0.97, scale: 3, left_name: '甲', right_name: '乙' },
      outputs: { combined_video: false, rally_videos: false, premiere_xml: true },
      clips: [
        { clipId: 'clip_1', source: 'detected', sourceRallyId: 'rally_001', rallyIndex: 1, bounceCount: 5,
          defaultStart: 0, defaultEnd: 3, start: 0, end: 2.5, selected: true },
        { clipId: 'clip_2', source: 'detected', sourceRallyId: 'rally_002', rallyIndex: 2, bounceCount: 6,
          defaultStart: 3.5, defaultEnd: 8, start: 3.5, end: 8, selected: false },
      ] };
    window.ttcut.openHistory = vi.fn(async (id: string) => ({ analysisId: id, video: selected, analysis, calibration,
      ...(id === draftId ? { customEditorDraft: structuredClone(draft) } : {}) }));
    window.ttcut.deleteHistory = vi.fn().mockResolvedValue(undefined);
    const common = { schema_version: 1 as const, video_name: selected.name, duration_seconds: 10, cover_url: null,
      source_status: 'available' as const, completion_kind: 'analysis' as const, output_path: null, source_key: 'match' };
    vi.mocked(window.ttcut.listHistory).mockResolvedValue([
      { ...common, id: latestId, analyzed_at: '2026-12-14T09:10:00.000Z', rally_count: 2, has_draft: false },
      { ...common, id: draftId, analyzed_at: '2026-12-12T09:00:00.000Z', rally_count: 2, has_draft: true,
        draft_saved_at: '2026-12-13T13:36:00.000Z' },
    ]);
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'History' }));
    expect(await screen.findAllByText('match.mp4')).toHaveLength(1);
    expect(screen.getByText(/^Last modified /)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit draft' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Delete the history for match.mp4' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '2 versions' }));
    const versions = screen.getByRole('list', { name: 'History versions of match.mp4' });
    expect(within(versions).getAllByRole('listitem')).toHaveLength(2);
    // Versions are listed by recent activity, so the newer analysis comes first.
    expect(within(versions).getAllByRole('listitem')[0]).toHaveTextContent(/^Analyzed /);
    expect(within(versions).getAllByRole('listitem')[1]).toHaveTextContent(/^Last modified /);
    fireEvent.click(within(versions).getAllByRole('button', { name: /^Delete the .* version of match\.mp4$/ })[0]!);
    const dialog = screen.getByRole('dialog');
    expect(dialog).toHaveTextContent(/The analysis version from .* will be deleted\. Other versions are kept\./);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(window.ttcut.deleteHistory).toHaveBeenCalledWith(latestId));

    // The explicit resume action opens the stored draft without a mode-selection detour.
    fireEvent.click(screen.getAllByRole('button', { name: 'Edit draft' })[0]!);
    expect(await screen.findByRole('region', { name: 'Custom cut timeline' })).toBeVisible();
    expect(window.ttcut.openHistory).toHaveBeenLastCalledWith(draftId);
    expect(screen.getByRole('checkbox', { name: 'Rally 2' })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Loop playback' })).toBeVisible();
    await act(async () => { await Promise.resolve(); });
    expect(window.ttcut.saveCustomEditorDraft).not.toHaveBeenCalled();
  });
});

