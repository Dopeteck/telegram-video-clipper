import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TelegramBot, parseUploadAction, parseEditStyleAction, parseEditPresetAction } from '../src/bot';
import { TelegramMessage, TelegramUser, TelegramChat, TelegramCallbackQuery, TelegramWebhookUpdate } from '../src/types';

// Mock fetch
const mockFetch = vi.fn();
global.fetch = mockFetch;

// Mock D1Database and R2Bucket
const mockDB = {
  prepare: vi.fn().mockReturnValue({
    bind: vi.fn().mockReturnValue({
      run: vi.fn().mockResolvedValue({ success: true }),
      first: vi.fn().mockResolvedValue(null),
      all: vi.fn().mockResolvedValue({ results: [] }),
    }),
  }),
};

const mockR2 = {
  initiateMultipartUpload: vi.fn().mockResolvedValue({
    uploadId: 'test-upload-id',
    key: 'test-key',
    expiresAt: Date.now() + 3600000,
    partUrls: [],
  }),
  abortMultipartUpload: vi.fn().mockResolvedValue(undefined),
};

vi.mock('../src/db', () => ({
  Database: vi.fn().mockImplementation(() => ({
    createUpload: vi.fn().mockResolvedValue({
      id: 'upload-123',
      status: 'uploading',
    }),
    getUpload: vi.fn().mockResolvedValue(null),
    updateUpload: vi.fn().mockResolvedValue(null),
    getUserUploads: vi.fn().mockResolvedValue([]),
    createUser: vi.fn().mockResolvedValue({}),
    getUser: vi.fn().mockResolvedValue(null),
    updateUser: vi.fn().mockResolvedValue(null),
    createJob: vi.fn().mockResolvedValue({}),
    getJob: vi.fn().mockResolvedValue(null),
    updateJob: vi.fn().mockResolvedValue(null),
    getUserJobs: vi.fn().mockResolvedValue([]),
    createEditorSession: vi.fn().mockImplementation(async (session) => ({ ...session, created_at: Date.now() })),
    getEditorSession: vi.fn().mockResolvedValue(null),
    deleteEditorSession: vi.fn().mockResolvedValue(undefined),
  })),
}));

vi.mock('../src/r2', () => ({
  R2Uploader: vi.fn().mockImplementation(() => mockR2),
}));

describe('parseUploadAction', () => {
  it.each([
    ['upload_process_upload_1793706123456_12345', 'process', 'upload_1793706123456_12345'],
    ['upload_retry_upload_1793706123456_12345', 'retry', 'upload_1793706123456_12345'],
    ['upload_cancel_upload_1793706123456_12345', 'cancel', 'upload_1793706123456_12345'],
  ])('preserves the full upload ID for %s', (callbackData, actionType, uploadId) => {
    expect(parseUploadAction(callbackData)).toEqual({ actionType, uploadId });
  });

  it.each(['upload_video', 'upload_process_', 'my_uploads', 'upload_delete_upload_123'])(
    'rejects malformed or unsupported upload callback data: %s',
    (callbackData) => {
      expect(parseUploadAction(callbackData)).toBeNull();
    }
  );
});

describe('parseEditStyleAction', () => {
  it.each([
    ['es_job_0123456789abcdef0123456789abcdef_123456_0_a', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'auto', 'standard'],
    ['es_job_0123456789abcdef0123456789abcdef_123456_2_s', 'job_0123456789abcdef0123456789abcdef_123456', 2, 'standard', 'standard'],
    ['es_job_0123456789abcdef0123456789abcdef_123456_1_p', 'job_0123456789abcdef0123456789abcdef_123456', 1, 'podcast_monochrome', 'standard'],
    ['es_job_0123456789abcdef0123456789abcdef_123456_0_f', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'standard', 'social_shortform'],
    ['es_job_0123456789abcdef0123456789abcdef_123456_0_fp', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'podcast_monochrome', 'social_shortform'],
    ['es_job_0123456789abcdef0123456789abcdef_123456_0_va', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'auto', 'viral_shortform'],
    ['es_job_0123456789abcdef0123456789abcdef_123456_0_vs', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'standard', 'viral_shortform'],
    ['es_job_0123456789abcdef0123456789abcdef_123456_0_sa', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'auto', 'standard'],
  ])('parses Telegram editor callback %s', (callbackData, jobId, clipIndex, visualTreatment, editPreset) => {
    expect(parseEditStyleAction(callbackData)).toEqual({ jobId, clipIndex, visualTreatment, editPreset });
  });

  it.each([
    'es_job_123_x_a',
    'es_job_123_0_unknown',
    'es__0_a',
    `es_${'x'.repeat(70)}_0_a`,
  ])('rejects invalid or oversized editor callback data: %s', (callbackData) => {
    expect(parseEditStyleAction(callbackData)).toBeNull();
  });
});

describe('parseEditPresetAction', () => {
  it.each([
    ['em_job_0123456789abcdef0123456789abcdef_123456_0_f', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'social_shortform'],
    ['em_job_0123456789abcdef0123456789abcdef_123456_0_v', 'job_0123456789abcdef0123456789abcdef_123456', 0, 'viral_shortform'],
    ['em_job_0123456789abcdef0123456789abcdef_123456_2_s', 'job_0123456789abcdef0123456789abcdef_123456', 2, 'standard'],
  ])('parses edit-goal callback %s', (callbackData, jobId, clipIndex, editPreset) => {
    expect(parseEditPresetAction(callbackData)).toEqual({ jobId, clipIndex, editPreset });
  });

  it.each([
    'em_job_123_x_f',
    'em_job_123_0_unknown',
    'em__0_f',
    `em_${'x'.repeat(70)}_0_f`,
  ])('rejects malformed or oversized edit-goal callback data: %s', (callbackData) => {
    expect(parseEditPresetAction(callbackData)).toBeNull();
  });
});

describe('TelegramBot', () => {
  let bot: TelegramBot;
  const mockEnv = {
    TELEGRAM_BOT_TOKEN: 'test_token',
    GITHUB_TOKEN: 'test_github_token',
    EDITOR_GITHUB_REPO: 'Dopeteck/telegram-video-editor',
    BROLL_ALLOWED_TELEGRAM_USER_IDS: '',
    TELEGRAM_WEBHOOK_SECRET: 'test_secret',
    APP_ORIGIN: 'https://test.example.com',
    DB: mockDB as any,
    R2_BUCKET: {} as any,
    MAX_UPLOAD_BYTES: '2147483648',
    CHUNK_SIZE: '5242880',
    MAX_CONCURRENT_CHUNKS: '3',
    UPLOAD_EXPIRY_HOURS: '24',
    CLEANUP_INTERVAL_MINUTES: '60',
    MAX_CONCURRENT_UPLOADS_PER_USER: '2',
    RATE_LIMIT_WINDOW_SECONDS: '60',
    RATE_LIMIT_MAX_REQUESTS: '30',
    SESSION_SECRET: 'test_session_secret',
    R2_ACCOUNT_ID: 'test_account',
    R2_ACCESS_KEY_ID: 'test_key',
    R2_SECRET_ACCESS_KEY: 'test_secret',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    bot = new TelegramBot(mockEnv as any);
  });

  describe('handleWebhook', () => {
    it('should handle /start command', async () => {
      const message: TelegramMessage = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        text: '/start',
      };

      const update: TelegramWebhookUpdate = { update_id: 1, message };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });

      const result = await bot.handleWebhook(update);
      expect(result.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/sendMessage',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('Welcome'),
        })
      );
    });

    it('should handle /help command', async () => {
      const message: TelegramMessage = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        text: '/help',
      };

      const update: TelegramWebhookUpdate = { update_id: 1, message };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });

      const result = await bot.handleWebhook(update);
      expect(result.ok).toBe(true);
    });

    it('should return the Telegram user ID for /whoami', async () => {
      const message: TelegramMessage = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        text: '/whoami',
      };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });
      await bot.handleWebhook({ update_id: 1, message });
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/sendMessage',
        expect.objectContaining({ body: expect.stringContaining('<code>123</code>') })
      );
    });

    it('lists completed clips for /edit and sends real line breaks when none are found', async () => {
      const message: TelegramMessage = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        text: '/edit',
      };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });
      await bot.handleWebhook({ update_id: 1, message });
      const request = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/sendMessage'));
      expect(request).toBeTruthy();
      const payload = JSON.parse(request![1].body as string);
      expect(payload.text).toContain('AI Video Editor');
      expect(payload.text).toContain('\n\nI could not find any completed clips yet');
      expect(payload.text).not.toContain('\\n');
      const keyboardLabels = payload.reply_markup.keyboard.flat().map((button: { text: string }) => button.text);
      expect(keyboardLabels).toContain('✂️ Edit a Clipped Video');
    });

    it('starts an automatic viral short edit without a campaign brief and preserves edit options', async () => {
      const jobId = 'job_0123456789abcdef0123456789abcdef_123456';
      const clipKey = `jobs/${jobId}/viral-candidate.mp4`;
      (bot as any).db.getJob.mockResolvedValueOnce({
        id: jobId,
        telegram_user_id: 123,
        status: 'completed',
        clips_json: JSON.stringify([clipKey]),
      });
      mockFetch.mockImplementation(async (url: string) => {
        if (String(url).includes('/actions/workflows/edit-clip.yml/dispatches')) {
          return { ok: true, status: 204, text: () => Promise.resolve('') };
        }
        return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, result: {} }) };
      });

      const query: TelegramCallbackQuery = {
        id: 'viral-edit-query',
        from: { id: 123, is_bot: false, first_name: 'Test' },
        message: {
          message_id: 88,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 123, type: 'private' },
        },
        chat_instance: 'chat123',
        data: `es_${jobId}_0_vs`,
      };

      await bot.handleWebhook({ update_id: 88, callback_query: query });

      const dispatchRequest = mockFetch.mock.calls.find(([url]) =>
        String(url).includes('/actions/workflows/edit-clip.yml/dispatches')
      );
      expect(dispatchRequest).toBeTruthy();
      const dispatch = JSON.parse(dispatchRequest![1].body as string);
      expect(dispatch.inputs).toMatchObject({
        clip_key: clipKey,
        visual_treatment: 'standard',
        edit_preset: 'viral_shortform',
        caption_mode: 'force',
      });
      expect(dispatch.inputs).not.toHaveProperty('campaign_brief');
      expect((bot as any).db.createEditorSession).not.toHaveBeenCalled();
      const startedMessage = mockFetch.mock.calls
        .filter(([url]) => String(url).endsWith('/editMessageText'))
        .map(([, init]) => JSON.parse((init as any).body as string))
        .find((payload) => payload.text.includes('Starting the AI editor'));
      expect(startedMessage).toBeTruthy();
      expect(startedMessage.text).toContain('Viral moment cut (35–60s)');
    });

    it('asks for a campaign brief after the user selects a social cut and visual look', async () => {
      const jobId = 'job_0123456789abcdef0123456789abcdef_123456';
      const clipKey = `jobs/${jobId}/clip.mp4`;
      (bot as any).db.getJob.mockResolvedValueOnce({
        id: jobId,
        telegram_user_id: 123,
        status: 'completed',
        clips_json: JSON.stringify([clipKey]),
      });
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true, result: {} }),
      });

      const query: TelegramCallbackQuery = {
        id: 'campaign-query',
        from: { id: 123, is_bot: false, first_name: 'Test' },
        message: {
          message_id: 77,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 123, type: 'private' },
        },
        chat_instance: 'chat123',
        data: `es_${jobId}_0_fp`,
      };

      await bot.handleWebhook({ update_id: 77, callback_query: query });

      expect((bot as any).db.createEditorSession).toHaveBeenCalledWith({
        telegram_user_id: 123,
        telegram_chat_id: 123,
        prompt_message_id: 77,
        clip_key: clipKey,
        visual_treatment: 'podcast_monochrome',
        edit_preset: 'social_shortform',
      });
      const promptRequest = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/editMessageText'));
      expect(promptRequest).toBeTruthy();
      const prompt = JSON.parse(promptRequest![1].body as string);
      expect(prompt.text).toContain('Send this campaign');
      expect(prompt.text).toContain('Must communicate');
      expect(prompt.reply_markup.inline_keyboard[0][0].callback_data).toBe('edit_campaign_cancel');
      expect(mockFetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/actions/workflows/edit-clip.yml/dispatches'),
        expect.anything(),
      );
    });

    it('passes the Telegram campaign brief to the editor workflow dispatch', async () => {
      const campaignBrief = [
        'Campaign: Youth Digital Wellbeing',
        'Goal: explain how engagement design harms young people.',
        'Audience: teenagers, parents and educators.',
        'Must communicate: addictive design and effects on young people.',
        'Exclude: unrelated company acquisitions and stock prices.',
        'CTA: encourage healthier platform design.',
      ].join('\n');
      (bot as any).db.getEditorSession.mockResolvedValueOnce({
        telegram_user_id: 123,
        telegram_chat_id: 123,
        prompt_message_id: 77,
        clip_key: 'jobs/job_123/clip.mp4',
        visual_treatment: 'podcast_monochrome',
        edit_preset: 'social_shortform',
        created_at: Date.now(),
      });
      mockFetch.mockImplementation(async (url: string) => {
        if (url.includes('/actions/workflows/edit-clip.yml/dispatches')) {
          return { ok: true, status: 204, text: () => Promise.resolve('') };
        }
        return { ok: true, status: 200, json: () => Promise.resolve({ ok: true, result: {} }) };
      });

      const message: TelegramMessage = {
        message_id: 78,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        text: campaignBrief,
      };

      await bot.handleWebhook({ update_id: 78, message });

      const dispatchRequest = mockFetch.mock.calls.find(([url]) =>
        String(url).includes('/actions/workflows/edit-clip.yml/dispatches')
      );
      expect(dispatchRequest).toBeTruthy();
      const dispatch = JSON.parse(dispatchRequest![1].body as string);
      expect(dispatch.ref).toBe('main');
      expect(dispatch.inputs).toMatchObject({
        clip_key: 'jobs/job_123/clip.mp4',
        visual_treatment: 'podcast_monochrome',
        edit_preset: 'social_shortform',
        caption_mode: 'force',
        campaign_brief: campaignBrief,
      });
      expect((bot as any).db.deleteEditorSession).toHaveBeenCalledWith(123);
    });

    it('keeps the campaign prompt active when the brief is too short', async () => {
      (bot as any).db.getEditorSession.mockResolvedValueOnce({
        telegram_user_id: 123,
        telegram_chat_id: 123,
        prompt_message_id: 77,
        clip_key: 'jobs/job_123/clip.mp4',
        visual_treatment: 'auto',
        edit_preset: 'social_shortform',
        created_at: Date.now(),
      });
      mockFetch.mockResolvedValue({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ ok: true, result: {} }),
      });
      const message: TelegramMessage = {
        message_id: 79,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        text: 'Youth campaign',
      };

      await bot.handleWebhook({ update_id: 79, message });

      expect((bot as any).db.deleteEditorSession).not.toHaveBeenCalled();
      expect(mockFetch).not.toHaveBeenCalledWith(
        expect.stringContaining('/actions/workflows/edit-clip.yml/dispatches'),
        expect.anything(),
      );
      const promptRequest = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/editMessageText'));
      const prompt = JSON.parse(promptRequest![1].body as string);
      expect(prompt.text).toContain('campaign brief is too short');
    });

    it('keeps /broll locked until the Telegram user is allowlisted', async () => {
      const message: TelegramMessage = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        text: '/broll',
      };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });
      await bot.handleWebhook({ update_id: 1, message });
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/sendMessage',
        expect.objectContaining({ body: expect.stringContaining('BROLL_ALLOWED_TELEGRAM_USER_IDS') })
      );
    });

    it('should handle document upload', async () => {
      const message: TelegramMessage = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        document: {
          file_id: 'file123',
          file_unique_id: 'unique123',
          file_name: 'video.mp4',
          mime_type: 'video/mp4',
          file_size: 1000000,
        },
      };

      const update: TelegramWebhookUpdate = { update_id: 1, message };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });

      const result = await bot.handleWebhook(update);
      expect(result.ok).toBe(true);
    });

    it('should reject unsupported file type', async () => {
      const message: TelegramMessage = {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 123, type: 'private' },
        from: { id: 123, is_bot: false, first_name: 'Test' },
        document: {
          file_id: 'file123',
          file_unique_id: 'unique123',
          file_name: 'document.pdf',
          mime_type: 'application/pdf',
          file_size: 1000000,
        },
      };

      const update: TelegramWebhookUpdate = { update_id: 1, message };
      mockFetch.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });

      const result = await bot.handleWebhook(update);
      expect(result.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/sendMessage',
        expect.objectContaining({
          body: expect.stringContaining('Unsupported file type'),
        })
      );
    });
  });

  describe('handleCallbackQuery', () => {
    it('should handle my_uploads callback', async () => {
      const query: TelegramCallbackQuery = {
        id: 'query123',
        from: { id: 123, is_bot: false, first_name: 'Test' },
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 123, type: 'private' },
        },
        chat_instance: 'chat123',
        data: 'my_uploads',
      };

      const update: TelegramWebhookUpdate = { update_id: 1, callback_query: query };
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });

      const result = await bot.handleWebhook(update);
      expect(result.ok).toBe(true);
    });

    it('should answer callback query', async () => {
      const query: TelegramCallbackQuery = {
        id: 'query123',
        from: { id: 123, is_bot: false, first_name: 'Test' },
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 123, type: 'private' },
        },
        chat_instance: 'chat123',
        data: 'help',
      };

      const update: TelegramWebhookUpdate = { update_id: 1, callback_query: query };
      mockFetch
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) })
        .mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ ok: true, result: {} }) });

      const result = await bot.handleWebhook(update);
      expect(result.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/answerCallbackQuery',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('query123'),
        })
      );
    });
  });

  describe('setWebhook', () => {
    it('should set webhook with secret token', async () => {
      mockFetch.mockResolvedValueOnce({ 
        ok: true, 
        json: () => Promise.resolve({ ok: true, result: true, description: 'Webhook was set' }) 
      });

      const result = await bot.setWebhook('https://test.example.com');
      expect(result.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/setWebhook',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('test_secret'),
        })
      );
    });
  });

  describe('setMyCommands', () => {
    it('should set bot commands', async () => {
      mockFetch.mockResolvedValueOnce({ 
        ok: true, 
        json: () => Promise.resolve({ ok: true, result: true }) 
      });

      const result = await bot.setMyCommands();
      expect(result.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/setMyCommands',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('start'),
        })
      );
      const request = mockFetch.mock.calls.find(([url]) => String(url).endsWith('/setMyCommands'));
      const payload = JSON.parse(request![1].body as string);
      expect(payload.commands.map((command: { command: string }) => command.command)).toContain('cancel');
    });
  });

  describe('setMenuButton', () => {
    it('should set menu button to web app', async () => {
      mockFetch.mockResolvedValueOnce({ 
        ok: true, 
        json: () => Promise.resolve({ ok: true, result: true }) 
      });

      const result = await bot.setMenuButton();
      expect(result.ok).toBe(true);
      expect(mockFetch).toHaveBeenCalledWith(
        'https://api.telegram.org/bottest_token/setChatMenuButton',
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining('web_app'),
        })
      );
    });
  });
});