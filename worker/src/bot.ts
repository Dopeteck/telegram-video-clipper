import { Env, TelegramWebhookUpdate, TelegramMessage, TelegramUser, TelegramReplyKeyboardMarkup, TelegramKeyboardButton, TelegramWebAppInfo, ApiResponse, TelegramCallbackQuery, TelegramInlineQuery, TelegramInlineKeyboardButton, TelegramInlineKeyboardMarkup, Job, EditorSession } from './types';
import { validateTelegramInitData, createApiResponse, sanitizeFilename, validateMimeType, validateFileExtension, getExtensionFromMimeType } from './utils';
import { Database } from './db';
import { R2Uploader } from './r2';
import { createProcessingJob } from './api';

const MAIN_KEYBOARD: TelegramReplyKeyboardMarkup = {
  keyboard: [
    [{ text: '🎬 Upload Video', web_app: { url: '' } }],
    [{ text: '📂 My Uploads' }],
    [{ text: '✂️ Edit a Clipped Video' }],
    [{ text: '⚙️ Settings' }],
    [{ text: '❓ Help' }],
  ],
  resize_keyboard: true,
  persistent: true,
  one_time_keyboard: false,
};

const HELP_MESSAGE = `
🎬 <b>Telegram Video Clipper Bot</b>

<b>Main Features:</b>
• Upload long videos directly from your phone
• Videos are stored securely in private Cloudflare R2
• Track upload progress in real-time
• Resume interrupted uploads
• Process videos into clips with Chopify
• Upload rights-cleared B-roll footage for the AI editor
• Use /edit for automatic 35–60s viral cuts or a full AI edit

<b>How to Use:</b>
1. Tap <b>🎬 Upload Video</b> to open the Mini App
2. Select a video from your gallery or record one
3. Watch the upload progress
4. Tap "Start Processing" on completed uploads
5. Type /edit and choose a finished clip
6. Choose a viral short (35–60s) for an automatic high-retention moment, or choose a full clip edit
7. Choose Auto, Standard colour, or Podcast monochrome; viral shorts keep the source framing (no artificial zoom), preserve existing captions by default, and add one static opening title
8. For a campaign-specific social cut, send the campaign brief when asked
9. Receive the edited copy directly in Telegram — no GitHub visit needed
10. Type /cancel to cancel a pending campaign-brief prompt

<b>Supported Formats:</b> MP4, MOV, MKV, WebM, M4V, AVI
<b>Max File Size:</b> 2 GB

For support, contact the bot administrator.
`;

export type EditorVisualTreatment = 'auto' | 'standard' | 'podcast_monochrome';
export type EditorEditPreset = 'standard' | 'social_shortform' | 'viral_shortform';

export function parseEditStyleAction(action: string): {
  jobId: string;
  clipIndex: number;
  visualTreatment: EditorVisualTreatment;
  editPreset: EditorEditPreset;
} | null {
  if (!action.startsWith('es_') || new TextEncoder().encode(action).byteLength > 64) return null;

  const parts = action.split('_');
  if (parts.length < 5) return null;

  const styleCode = parts.pop() || '';
  const clipIndex = Number(parts.pop());
  const jobId = parts.slice(1).join('_');
  const selections: Record<string, { visualTreatment: EditorVisualTreatment; editPreset: EditorEditPreset }> = {
    // Legacy single-choice callbacks remain valid for older Telegram messages.
    a: { visualTreatment: 'auto', editPreset: 'standard' },
    s: { visualTreatment: 'standard', editPreset: 'standard' },
    p: { visualTreatment: 'podcast_monochrome', editPreset: 'standard' },
    f: { visualTreatment: 'standard', editPreset: 'social_shortform' },
    v: { visualTreatment: 'auto', editPreset: 'viral_shortform' },
    // New two-part callbacks: edit preset + visual treatment.
    sa: { visualTreatment: 'auto', editPreset: 'standard' },
    ss: { visualTreatment: 'standard', editPreset: 'standard' },
    sp: { visualTreatment: 'podcast_monochrome', editPreset: 'standard' },
    fa: { visualTreatment: 'auto', editPreset: 'social_shortform' },
    fs: { visualTreatment: 'standard', editPreset: 'social_shortform' },
    fp: { visualTreatment: 'podcast_monochrome', editPreset: 'social_shortform' },
    va: { visualTreatment: 'auto', editPreset: 'viral_shortform' },
    vs: { visualTreatment: 'standard', editPreset: 'viral_shortform' },
    vp: { visualTreatment: 'podcast_monochrome', editPreset: 'viral_shortform' },
  };
  const selection = selections[styleCode];

  if (!jobId || !Number.isSafeInteger(clipIndex) || clipIndex < 0 || !selection) {
    return null;
  }

  return { jobId, clipIndex, ...selection };
}

export function parseEditPresetAction(action: string): {
  jobId: string;
  clipIndex: number;
  editPreset: EditorEditPreset;
} | null {
  if (!action.startsWith('em_') || new TextEncoder().encode(action).byteLength > 64) return null;

  const parts = action.split('_');
  if (parts.length < 5) return null;

  const presetCode = parts.pop() || '';
  const clipIndex = Number(parts.pop());
  const jobId = parts.slice(1).join('_');
  const editPreset = presetCode === 'f'
    ? 'social_shortform'
    : presetCode === 'v' ? 'viral_shortform'
      : presetCode === 's' ? 'standard' : null;

  if (!jobId || !Number.isSafeInteger(clipIndex) || clipIndex < 0 || !editPreset) {
    return null;
  }

  return { jobId, clipIndex, editPreset };
}

export function parseUploadAction(action: string): { actionType: 'cancel' | 'retry' | 'process'; uploadId: string } | null {
  const match = action.match(/^upload_(cancel|retry|process)_(.+)$/);
  if (!match) return null;

  const [, actionType, uploadId] = match;
  if (!uploadId) return null;

  return {
    actionType: actionType as 'cancel' | 'retry' | 'process',
    uploadId,
  };
}

const SETTINGS_MESSAGE = `
⚙️ <b>Settings</b>

<b>Default Processing Options:</b>
These will be applied to future video processing jobs.

• <b>Aspect Ratio:</b> 9:16 (vertical for Shorts/Reels/TikTok)
• <b>Caption Style:</b> Default
• <b>Remove Filler Words:</b> Off
• <b>Audio Normalization:</b> Off

<i>Processing features coming in future updates.</i>
`;

export class TelegramBot {
  private db: Database;
  private r2: R2Uploader;
  private botToken: string;
  private webhookSecret: string;
  private workerSecret: string;
  private workerUrl: string;
  private miniappUrl: string;
  private maxUploadBytes: number;
  private chunkSize: number;
  private env: Env;

  constructor(env: Env) {
    this.env = env;
    this.botToken = env.TELEGRAM_BOT_TOKEN;
    this.webhookSecret = env.TELEGRAM_WEBHOOK_SECRET;
    this.workerSecret = env.WORKER_SECRET;
    this.workerUrl = env.WORKER_URL;
    this.miniappUrl = env.MINIAPP_URL;
    this.maxUploadBytes = parseInt(env.MAX_UPLOAD_BYTES || '2147483648', 10);
    this.chunkSize = parseInt(env.CHUNK_SIZE || '5242880', 10);
    this.db = new Database(env.DB, env);
    this.r2 = new R2Uploader(env);
  }

  async handleWebhook(update: TelegramWebhookUpdate): Promise<ApiResponse> {
    if (update.message) {
      return this.handleMessage(update.message);
    }
    if (update.callback_query) {
      return this.handleCallbackQuery(update.callback_query);
    }
    if (update.inline_query) {
      return this.handleInlineQuery(update.inline_query);
    }
    return createApiResponse(true, { ok: true });
  }

  private async handleMessage(message: TelegramMessage): Promise<ApiResponse> {
    const userId = message.from?.id;
    const chatId = message.chat.id;

    if (!userId) return createApiResponse(false, undefined, 'No user ID');

    await this.upsertUser(message.from!);

    const keyboard = this.getMainKeyboard();

    if (message.text === '/start') {
      return this.sendWelcomeMessage(chatId, userId);
    }

    if (message.text === '/help') {
      return this.sendMessage(chatId, HELP_MESSAGE, { parse_mode: 'HTML', reply_markup: keyboard });
    }

    if (message.text === '/settings') {
      return this.sendMessage(chatId, SETTINGS_MESSAGE, { parse_mode: 'HTML', reply_markup: keyboard });
    }

    if (message.text === '/uploads') {
      return this.showUserUploads(chatId, userId);
    }

    if (message.text === '/edit' || message.text === '✂️ Edit a Clipped Video') {
      await this.db.deleteEditorSession(userId);
      return this.showEditableClips(chatId, userId);
    }

    if (message.text === '/cancel') {
      const session = await this.db.getEditorSession(userId);
      if (!session) {
        return this.sendMessage(chatId, 'There is no pending campaign-brief request to cancel.');
      }
      await this.db.deleteEditorSession(userId);
      return this.editMessage(
        session.telegram_chat_id,
        session.prompt_message_id,
        '✖️ <b>Campaign edit cancelled.</b> Your original clip has not been changed.',
        { parse_mode: 'HTML', reply_markup: this.getMainKeyboard() },
      );
    }

    if (message.text === '/whoami') {
      return this.sendMessage(chatId, 'Your Telegram user ID is <code>' + userId + '</code>.', { parse_mode: 'HTML' });
    }

    if (message.text === '/broll' || message.text === '🎞 B-roll Library') {
      return this.showBrollLibrary(chatId, userId);
    }

    if (message.text === '🎬 Upload Video') {
      return this.sendMessage(chatId, 'Tap the button below to upload a video:', { reply_markup: keyboard });
    }

    if (message.text === '📂 My Uploads') {
      return this.showUserUploads(chatId, userId);
    }

    if (message.text === '⚙️ Settings') {
      return this.sendMessage(chatId, SETTINGS_MESSAGE, { parse_mode: 'HTML', reply_markup: keyboard });
    }

    if (message.text === '❓ Help') {
      return this.sendMessage(chatId, HELP_MESSAGE, { parse_mode: 'HTML', reply_markup: keyboard });
    }

    if (message.text) {
      const editorSession = await this.db.getEditorSession(userId);
      if (editorSession) {
        return this.handleCampaignBriefMessage(chatId, editorSession, message.text);
      }
    }

    if (message.document || message.video) {
      return this.handleMediaUpload(message, userId, chatId);
    }

    return this.sendMessage(chatId, 'Use the buttons below or type /help for instructions.', { reply_markup: keyboard });
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<ApiResponse> {
    const userId = query.from.id;
    const chatId = query.message?.chat.id;
    const messageId = query.message?.message_id;
    const data = query.data;

    if (!chatId || !messageId || !data) {
      return createApiResponse(false, undefined, 'Invalid callback query');
    }

    await this.answerCallbackQuery(query.id);

    switch (data) {
      case 'my_uploads':
        return this.showUserUploads(chatId, userId, messageId);
      case 'settings':
        return this.editMessage(chatId, messageId, SETTINGS_MESSAGE, { parse_mode: 'HTML' });
      case 'help':
        return this.editMessage(chatId, messageId, HELP_MESSAGE, { parse_mode: 'HTML' });
      case 'edit_back':
        await this.db.deleteEditorSession(userId);
        return this.showEditableClips(chatId, userId, messageId);
      case 'edit_campaign_cancel':
        await this.db.deleteEditorSession(userId);
        return this.editMessage(
          chatId,
          messageId,
          '✖️ <b>Campaign edit cancelled.</b> Your original clip has not been changed.',
          { parse_mode: 'HTML', reply_markup: this.getMainKeyboard() },
        );
      case 'upload_video':
        return this.sendMessage(chatId, 'Tap the button below to upload a video:', {
          reply_markup: this.getMainKeyboard(),
        });
      default:
        if (data.startsWith('upload_')) {
          return this.handleUploadAction(chatId, messageId, userId, data);
        }
        if (data.startsWith('job_')) {
          return this.handleJobAction(chatId, messageId, userId, data);
        }
        if (data.startsWith('edit_') || data.startsWith('es_') || data.startsWith('em_')) {
          return this.handleEditAction(chatId, messageId, userId, data);
        }
    }

    return createApiResponse(true, { ok: true });
  }

  private async handleInlineQuery(query: TelegramInlineQuery): Promise<ApiResponse> {
    return createApiResponse(true, { results: [] });
  }

  private async handleMediaUpload(message: TelegramMessage, userId: number, chatId: number): Promise<ApiResponse> {
    const media = message.document || message.video;
    if (!media) return createApiResponse(false, undefined, 'No media found');

    const fileName = media.file_name || `video_${Date.now()}${getExtensionFromMimeType(media.mime_type || 'video/mp4')}`;
    const mimeType = media.mime_type || 'video/mp4';
    const fileSize = media.file_size || 0;

    if (!validateMimeType(mimeType)) {
      return this.sendMessage(chatId, '❌ Unsupported file type. Please upload MP4, MOV, MKV, WebM, M4V, or AVI files.');
    }

    if (!validateFileExtension(fileName)) {
      return this.sendMessage(chatId, '❌ Unsupported file extension.');
    }

    if (fileSize > this.maxUploadBytes) {
      return this.sendMessage(chatId, `❌ File too large. Maximum size is 2 GB.`);
    }

    if (fileSize === 0) {
      return this.sendMessage(chatId, '❌ Empty file. Please upload a valid video.');
    }

    const uploadId = `upload_${Date.now()}_${userId}`;
    const objectKey = `uploads/${userId}/${uploadId}/${sanitizeFilename(fileName)}`;
    const totalParts = Math.ceil(fileSize / this.chunkSize);

    await this.db.createUpload({
      id: uploadId,
      telegram_user_id: userId,
      telegram_chat_id: chatId,
      original_filename: fileName,
      object_key: objectKey,
      file_size: fileSize,
      mime_type: mimeType,
      status: 'uploading',
    });

    const initResponse = await this.r2.initiateMultipartUpload(objectKey, mimeType, totalParts);
    await this.db.updateUpload(uploadId, { multipart_upload_id: initResponse.uploadId });

    const keyboard = this.getMainKeyboard();
    const uploadButtonKeyboard: TelegramInlineKeyboardMarkup = {
      inline_keyboard: [
        [{ text: '🚀 Start Upload', web_app: { url: `${this.miniappUrl}/miniapp/upload?upload_id=${uploadId}` } }],
        [{ text: '❌ Cancel', callback_data: `upload_cancel_${uploadId}` }],
      ],
    };

    return this.sendMessage(chatId, `📤 <b>Upload Ready</b>\n\nFile: <code>${fileName}</code>\nSize: ${this.formatBytes(fileSize)}\n\nTap the button below to start uploading:`, {
      parse_mode: 'HTML',
      reply_markup: uploadButtonKeyboard,
    });
  }

  private async handleUploadAction(chatId: number, messageId: number, userId: number, action: string): Promise<ApiResponse> {
    const parsedAction = parseUploadAction(action);
    if (!parsedAction) {
      return this.editMessage(chatId, messageId, '❌ Invalid upload action.');
    }
    const { actionType, uploadId } = parsedAction;

    const upload = await this.db.getUpload(uploadId);
    if (!upload || upload.telegram_user_id !== userId) {
      return this.editMessage(chatId, messageId, '❌ Upload not found or access denied.');
    }

    switch (actionType) {
      case 'cancel':
        if (upload.multipart_upload_id) {
          await this.r2.abortMultipartUpload(upload.object_key, upload.multipart_upload_id);
        }
        await this.db.updateUpload(uploadId, { status: 'aborted', error_message: 'Cancelled by user' });
        return this.editMessage(chatId, messageId, '❌ Upload cancelled.');
      
      case 'retry':
        if (upload.status !== 'failed' && upload.status !== 'aborted') {
          return this.editMessage(chatId, messageId, '❌ Can only retry failed or cancelled uploads.');
        }
        const totalParts = Math.ceil(upload.file_size / this.chunkSize);
        const initResponse = await this.r2.initiateMultipartUpload(upload.object_key, upload.mime_type, totalParts);
        await this.db.updateUpload(uploadId, { 
          status: 'uploading', 
          multipart_upload_id: initResponse.uploadId,
          error_message: null,
        });
        await this.db.deleteUploadParts(uploadId);
        return this.editMessage(chatId, messageId, `🔄 <b>Upload Ready for Retry</b>\n\nFile: <code>${upload.original_filename}</code>\nSize: ${this.formatBytes(upload.file_size)}\n\nTap the button below to resume:`, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '🚀 Resume Upload', web_app: { url: `${this.miniappUrl}/miniapp/upload?upload_id=${uploadId}` } }],
              [{ text: '❌ Cancel', callback_data: `upload_cancel_${uploadId}` }],
            ],
          },
        });

      case 'process':
        if (upload.status !== 'uploaded') {
          return this.editMessage(chatId, messageId, '❌ Can only process completed uploads.');
        }
        // Immediately show "Starting..." feedback
        await this.editMessage(chatId, messageId, `⏳ <b>Starting processing...</b>\n\nFile: <code>${upload.original_filename}</code>\n\nDispatching to GitHub Actions...`, {
          parse_mode: 'HTML',
        });
        
        try {
          const job = await createProcessingJob(
            this.env,
            this.db,
            upload.id,
            userId,
            '9:16',
            'default',
            false,
            false
          );
          
          let message = `✅ <b>Processing Started</b>\n\nJob ID: <code>${job.id}</code>\nFile: <code>${upload.original_filename}</code>\n\n`;
          
          if (job.github_run_url) {
            message += `🔗 <a href="${job.github_run_url}">View GitHub Actions Run</a>\n\n`;
          }
          
          message += `You'll receive the clips when processing completes.`;
          
          return this.editMessage(chatId, messageId, message, {
            parse_mode: 'HTML',
            reply_markup: this.getMainKeyboard(),
          });
        } catch (e) {
          return this.editMessage(chatId, messageId, `❌ Failed to start processing: ${e instanceof Error ? e.message : 'Unknown error'}`, {
            reply_markup: this.getMainKeyboard(),
          });
        }
    }

    return createApiResponse(true, { ok: true });
  }

  private async handleJobAction(chatId: number, messageId: number, userId: number, action: string): Promise<ApiResponse> {
    const [, actionType, jobId] = action.split('_');
    
    const db = this.db;
    const job = await db.getJob(jobId);
    if (!job || job.telegram_user_id !== userId) {
      return this.editMessage(chatId, messageId, '❌ Job not found or access denied.');
    }

    switch (actionType) {
      case 'progress':
        return this.editMessage(chatId, messageId, `📊 <b>Job Progress</b>\n\nJob ID: <code>${job.id}</code>\nStatus: ${job.status}\nClips: ${job.clip_count}`, {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'my_uploads' }]] },
        });

      case 'cancel':
        if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
          return this.editMessage(chatId, messageId, '❌ Cannot cancel completed/failed/cancelled job.');
        }
        await db.updateJob(jobId, { status: 'cancelled', error_message: 'Cancelled by user' });
        return this.editMessage(chatId, messageId, '❌ Job cancelled.', { reply_markup: this.getMainKeyboard() });

      case 'retry':
        if (job.status !== 'failed' && job.status !== 'cancelled') {
          return this.editMessage(chatId, messageId, '❌ Can only retry failed or cancelled jobs.');
        }
        await db.updateJob(jobId, { status: 'pending', error_message: null });
        // Dispatch via shared function (avoids external HTTP request)
        try {
          await createProcessingJob(
            this.env,
            this.db,
            job.upload_id,
            userId,
            job.aspect_ratio,
            job.caption_style,
            job.enable_tighten === 1,
            job.enable_loudnorm === 1
          );
        } catch (e) {
          console.error('Failed to dispatch retry workflow:', e);
        }
        return this.editMessage(chatId, messageId, '🔄 Job queued for retry.', { reply_markup: this.getMainKeyboard() });

      case 'download':
        return this.editMessage(chatId, messageId, '📥 Download links would be provided here when clips are ready.', {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '🔙 Back', callback_data: 'my_uploads' }]] },
        });

      case 'delete':
        return this.editMessage(chatId, messageId, '⚠️ <b>Confirm Delete</b>\n\nThis will permanently delete the job and all associated clips.\n\nAre you sure?', {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [
              [{ text: '✅ Yes, Delete', callback_data: `job_confirm_delete_${jobId}` }],
              [{ text: '❌ No', callback_data: 'my_uploads' }],
            ],
          },
        });

      case 'confirm_delete':
        await db.updateJob(jobId, { status: 'cancelled', error_message: 'Deleted by user' });
        // TODO: Delete clips from R2
        return this.editMessage(chatId, messageId, '🗑️ Job and clips deleted.', { reply_markup: this.getMainKeyboard() });
    }

    return createApiResponse(true, { ok: true });
  }

  private async getCompletedClipKeys(userId: number): Promise<Array<{ jobId: string; key: string; clipIndex: number }>> {
    const jobs = await this.db.getUserJobs(userId, 20, 0);
    const clips: Array<{ jobId: string; key: string; clipIndex: number }> = [];
    for (const job of jobs) {
      if (job.status !== 'completed') continue;
      let keys: string[] = [];
      try {
        keys = job.clips_json ? JSON.parse(job.clips_json) : [];
      } catch {
        console.error(`Invalid clips_json for completed job ${job.id}`);
      }
      if (!Array.isArray(keys) || keys.length === 0) {
        const listed = await this.env.R2_BUCKET.list({ prefix: `jobs/${job.id}/`, limit: 20 });
        keys = listed.objects.map((object) => object.key);
      }
      for (let clipIndex = 0; clipIndex < keys.length; clipIndex++) {
        const key = keys[clipIndex];
        if (typeof key === 'string' && key.startsWith(`jobs/${job.id}/`) &&
            key.split('/').length === 3 && key.toLowerCase().endsWith('.mp4')) {
          clips.push({ jobId: job.id, key, clipIndex });
        }
      }
      if (clips.length >= 10) break;
    }
    return clips.slice(0, 10);
  }

  private async showEditableClips(chatId: number, userId: number, messageId?: number): Promise<ApiResponse> {
    try {
      const clips = await this.getCompletedClipKeys(userId);
      if (clips.length === 0) {
        const message = '✂️ <b>AI Video Editor</b>\n\nI could not find any completed clips yet. Process a video first, then return here and type /edit.';
        if (messageId) return this.editMessage(chatId, messageId, message, { parse_mode: 'HTML' });
        return this.sendMessage(chatId, message, { parse_mode: 'HTML', reply_markup: this.getMainKeyboard() });
      }
      const keyboard: TelegramInlineKeyboardButton[][] = clips.map((clip) => {
        const filename = clip.key.split('/').pop() || 'Finished clip';
        return [{ text: `✂️ ${filename.slice(0, 48)}`, callback_data: `edit_clip_${clip.jobId}_${clip.clipIndex}` }];
      });
      const message = '✂️ <b>Choose a finished clip to edit</b>\n\nSelect one of your completed clips. The editor creates a separate edited copy and leaves the original untouched.';
      if (messageId) return this.editMessage(chatId, messageId, message, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
      return this.sendMessage(chatId, message, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
    } catch (error) {
      console.error('Could not list finished clips for editor:', error);
      return this.sendMessage(chatId, '❌ I could not load your finished clips. Please try /edit again in a moment.');
    }
  }

  private async startEditorWorkflow(
    chatId: number,
    messageId: number,
    clipKey: string,
    visualTreatment: EditorVisualTreatment,
    editPreset: EditorEditPreset,
    campaignBrief?: string,
  ): Promise<ApiResponse> {
    const token = this.env.GITHUB_TOKEN;
    const repository = (this.env.EDITOR_GITHUB_REPO || 'Dopeteck/telegram-video-editor').trim();
    if (!token) {
      return this.editMessage(
        chatId,
        messageId,
        '❌ The editor connection is not configured yet. Please contact the bot administrator.',
        { parse_mode: 'HTML' },
      );
    }

    const treatmentLabels: Record<EditorVisualTreatment, string> = {
      auto: 'Auto (AI chooses)',
      standard: 'Standard',
      podcast_monochrome: 'Podcast monochrome',
    };
    const presetLabels: Record<EditorEditPreset, string> = {
      standard: 'Full clip edit',
      social_shortform: 'Campaign social cut (35–60s)',
      viral_shortform: 'Viral moment cut (35–60s)',
    };
    const treatmentLabel = `${presetLabels[editPreset]} + ${treatmentLabels[visualTreatment]}`;

    await this.editMessage(
      chatId,
      messageId,
      `⏳ <b>Starting the AI editor...</b>\n\nEdit: <b>${treatmentLabel}</b>\nYour original clip will remain unchanged.`,
      { parse_mode: 'HTML' },
    );

    try {
      const inputs: Record<string, string> = {
        clip_key: clipKey,
        catalog_key: 'broll/catalog.json',
        whisper_model: 'small',
        visual_treatment: visualTreatment,
        edit_preset: editPreset,
        caption_mode: editPreset === 'social_shortform' ? 'force' : 'auto',
      };
      if (editPreset === 'social_shortform') {
        inputs.campaign_brief = campaignBrief || '';
      }

      const response = await fetch(
        `https://api.github.com/repos/${repository}/actions/workflows/edit-clip.yml/dispatches`,
        {
          method: 'POST',
          headers: {
            'Accept': 'application/vnd.github+json',
            'Authorization': `Bearer ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'telegram-video-clipper-worker',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ ref: 'main', inputs }),
        },
      );
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 300);
        throw new Error(`GitHub returned HTTP ${response.status}${detail ? `: ${detail}` : ''}`);
      }

      return this.editMessage(
        chatId,
        messageId,
        `✅ <b>AI editing started</b>\n\nClip: <code>${clipKey.split('/').pop()}</code>\nEdit: <b>${treatmentLabel}</b>${editPreset === 'social_shortform' ? '\nCampaign brief received and attached.' : ''}\n\nThe edited video will be delivered right here in Telegram. You do not need to open GitHub. The original remains untouched.`,
        { parse_mode: 'HTML', reply_markup: this.getMainKeyboard() },
      );
    } catch (error) {
      console.error('Editor workflow dispatch failed:', error);
      return this.editMessage(
        chatId,
        messageId,
        `❌ <b>Could not start the editor</b>\n\n${error instanceof Error ? error.message : 'Unknown error'}\n\nPlease try sending the campaign brief again or contact the bot administrator.`,
        { parse_mode: 'HTML' },
      );
    }
  }

  private async handleCampaignBriefMessage(
    chatId: number,
    session: EditorSession,
    rawBrief: string,
  ): Promise<ApiResponse> {
    if (chatId !== session.telegram_chat_id) {
      return this.sendMessage(chatId, 'Please send the campaign brief in the same chat where you selected the clip.');
    }

    const campaignBrief = rawBrief.trim();
    if (campaignBrief.length < 30) {
      return this.editMessage(
        session.telegram_chat_id,
        session.prompt_message_id,
        '⚠️ <b>The campaign brief is too short.</b>\n\nPlease include the campaign goal, audience, key messages, exclusions, and call to action. Send at least 30 characters, or use /cancel.',
        { parse_mode: 'HTML' },
      );
    }
    if (campaignBrief.length > 4000) {
      return this.editMessage(
        session.telegram_chat_id,
        session.prompt_message_id,
        '⚠️ <b>The campaign brief is too long.</b>\n\nTelegram campaign briefs are limited to 4,000 characters. Please shorten it and send again, or use /cancel.',
        { parse_mode: 'HTML' },
      );
    }

    const result = await this.startEditorWorkflow(
      session.telegram_chat_id,
      session.prompt_message_id,
      session.clip_key,
      session.visual_treatment,
      session.edit_preset,
      campaignBrief,
    );
    if (result.ok) {
      await this.db.deleteEditorSession(session.telegram_user_id);
    }
    return result;
  }

  private async handleEditAction(chatId: number, messageId: number, userId: number, action: string): Promise<ApiResponse> {
    const styleSelection = parseEditStyleAction(action);
    const modeSelection = parseEditPresetAction(action);
    const parts = action.split('_');
    const actionType = styleSelection ? 'style' : modeSelection ? 'mode' : parts[1];
    const clipIndex = styleSelection?.clipIndex ?? modeSelection?.clipIndex ?? Number(parts[parts.length - 1]);
    const jobId = styleSelection?.jobId ?? modeSelection?.jobId ?? parts.slice(2, -1).join('_');
    const visualTreatment: EditorVisualTreatment = styleSelection?.visualTreatment || 'auto';
    const editPreset: EditorEditPreset = styleSelection?.editPreset || modeSelection?.editPreset || 'standard';

    if (!['clip', 'confirm', 'style', 'mode'].includes(actionType) || !jobId || !Number.isInteger(clipIndex) || clipIndex < 0) {
      return this.editMessage(chatId, messageId, '❌ Invalid editor selection.');
    }

    const job = await this.db.getJob(jobId);
    if (!job || job.telegram_user_id !== userId || job.status !== 'completed') {
      return this.editMessage(chatId, messageId, '❌ This clip is unavailable or does not belong to your account.');
    }

    let keys: string[] = [];
    try { keys = job.clips_json ? JSON.parse(job.clips_json) : []; } catch { keys = []; }
    if (!Array.isArray(keys) || keys.length === 0) {
      const listed = await this.env.R2_BUCKET.list({ prefix: `jobs/${job.id}/`, limit: 20 });
      keys = listed.objects.map((object) => object.key);
    }
    const clipKey = keys[clipIndex];
    if (typeof clipKey !== 'string' || !clipKey.startsWith(`jobs/${job.id}/`) ||
        clipKey.split('/').length !== 3 || !clipKey.toLowerCase().endsWith('.mp4')) {
      return this.editMessage(chatId, messageId, '❌ I could not verify that clip. Please run /edit again.');
    }

    if (actionType === 'clip') {
      const filename = clipKey.split('/').pop() || 'finished clip';
      return this.editMessage(chatId, messageId,
        `<b>Choose the edit goal</b>\n\nClip: <code>${filename}</code>\n\nFirst choose what the edit should do. You will choose the visual look on the next screen, so you can combine both options.`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: [
          [{ text: '🎬 Full clip edit', callback_data: `em_${job.id}_${clipIndex}_s` }],
          [{ text: '🔥 Viral short · 35–60s', callback_data: `em_${job.id}_${clipIndex}_v` }],
          [{ text: '🎯 Campaign social cut · 35–60s', callback_data: `em_${job.id}_${clipIndex}_f` }],
          [{ text: '🔙 Choose another clip', callback_data: 'edit_back' }],
        ] } });
    }

    if (actionType === 'mode') {
      const presetLabel = editPreset === 'social_shortform'
        ? 'Campaign social cut (35–60s)'
        : editPreset === 'viral_shortform'
          ? 'Viral moment cut (35–60s)'
          : 'Full clip edit';
      const presetCode = editPreset === 'social_shortform'
        ? 'f'
        : editPreset === 'viral_shortform' ? 'v' : 's';
      return this.editMessage(chatId, messageId,
        `<b>Choose a visual look</b>\n\nEdit goal: <b>${presetLabel}</b>\n\nThis look will be combined with your selected edit goal.`,
        { parse_mode: 'HTML', reply_markup: { inline_keyboard: [
          [
            { text: '🤖 Auto look', callback_data: `es_${job.id}_${clipIndex}_${presetCode}a` },
            { text: '🎨 Standard colour', callback_data: `es_${job.id}_${clipIndex}_${presetCode}s` },
          ],
          [{ text: '🎙 Podcast monochrome', callback_data: `es_${job.id}_${clipIndex}_${presetCode}p` }],
          [{ text: '🔙 Choose another clip', callback_data: 'edit_back' }],
        ] } });
    }

    // Older Telegram messages may still contain the previous confirmation button.
    // Keep it working and treat it as the default Auto treatment.
    const selectedTreatment = actionType === 'confirm' ? 'auto' : visualTreatment;
    const selectedPreset: EditorEditPreset = actionType === 'confirm' ? 'standard' : editPreset;
    const treatmentLabels: Record<EditorVisualTreatment, string> = {
      auto: 'Auto (AI chooses)',
      standard: 'Standard',
      podcast_monochrome: 'Podcast monochrome',
    };
    const presetLabels: Record<EditorEditPreset, string> = {
      standard: 'Full clip edit',
      social_shortform: 'Campaign social cut (35–60s)',
      viral_shortform: 'Viral moment cut (35–60s)',
    };
    const treatmentLabel = `${presetLabels[selectedPreset]} + ${treatmentLabels[selectedTreatment]}`;

    if (selectedPreset === 'social_shortform') {
      if (!this.env.GITHUB_TOKEN) {
        return this.editMessage(
          chatId,
          messageId,
          '❌ The editor connection is not configured yet. Please contact the bot administrator.',
          { parse_mode: 'HTML' },
        );
      }
      await this.db.createEditorSession({
        telegram_user_id: userId,
        telegram_chat_id: chatId,
        prompt_message_id: messageId,
        clip_key: clipKey,
        visual_treatment: selectedTreatment,
        edit_preset: selectedPreset,
      });
      return this.editMessage(
        chatId,
        messageId,
        `📝 <b>Send this campaign's brief</b>\n\nThe AI will use it to choose a relevant passage and reject unrelated content. Send one message containing:\n\n<b>Campaign:</b> name\n<b>Goal:</b> what the campaign wants to achieve\n<b>Audience:</b> who the video should reach\n<b>Must communicate:</b> key messages or themes\n<b>Exclude:</b> off-topic subjects\n<b>CTA:</b> what viewers should think or do\n\nYou can use a different brief for every campaign. Send 30–4,000 characters. Type /cancel to stop.`,
        {
          parse_mode: 'HTML',
          reply_markup: { inline_keyboard: [[{ text: '✖️ Cancel', callback_data: 'edit_campaign_cancel' }]] },
        },
      );
    }

    return this.startEditorWorkflow(
      chatId,
      messageId,
      clipKey,
      selectedTreatment,
      selectedPreset,
    );
  }

  private async showBrollLibrary(chatId: number, userId: number): Promise<ApiResponse> {
    const allowedIds = (this.env.BROLL_ALLOWED_TELEGRAM_USER_IDS || '').split(',').map((value) => value.trim()).filter(Boolean);
    if (!allowedIds.includes(String(userId))) {
      const text = '🔒 <b>B-roll Library Access</b>\n\nYour Telegram ID: <code>' + userId + '</code>\n\nThe library is restricted to approved administrators. Add this ID to the Cloudflare Worker variable <code>BROLL_ALLOWED_TELEGRAM_USER_IDS</code>, then try /broll again.';
      return this.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: this.getMainKeyboard() });
    }
    return this.sendMessage(chatId, '🎞 <b>B-roll Library</b>\n\nUpload licensed or self-owned footage to the private R2 library. Add its description, tags, source and licence, then confirm the usage rights.', {
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '🎞 Open B-roll Library', web_app: { url: this.miniappUrl + '/miniapp/upload?mode=broll' } }]] },
    });
  }

  private async showUserUploads(chatId: number, userId: number, messageId?: number): Promise<ApiResponse> {
    const uploads = await this.db.getUserUploads(userId, 10);
    
    if (uploads.length === 0) {
      const text = '📂 <b>My Uploads</b>\n\nNo uploads yet. Tap "🎬 Upload Video" to get started!';
      if (messageId) {
        return this.editMessage(chatId, messageId, text, { parse_mode: 'HTML' });
      }
      return this.sendMessage(chatId, text, { parse_mode: 'HTML' });
    }

    let text = '📂 <b>My Uploads</b>\n\n';
    const keyboard: TelegramInlineKeyboardButton[][] = [];

    for (const upload of uploads) {
      const statusEmoji = this.getStatusEmoji(upload.status);
      text += `${statusEmoji} <code>${upload.original_filename}</code> — ${this.formatBytes(upload.file_size)} — ${this.formatDate(upload.created_at)}\n`;
      
      if (upload.status === 'uploading' || upload.status === 'failed' || upload.status === 'aborted') {
        keyboard.push([
          { text: `🔄 ${upload.original_filename.substring(0, 20)}`, callback_data: `upload_retry_${upload.id}` },
          { text: '❌', callback_data: `upload_cancel_${upload.id}` },
        ]);
      } else if (upload.status === 'uploaded') {
        keyboard.push([
          { text: `▶️ Process ${upload.original_filename.substring(0, 20)}`, callback_data: `upload_process_${upload.id}` },
          { text: '❌', callback_data: `upload_cancel_${upload.id}` },
        ]);
      }
    }

    keyboard.push([{ text: '🎬 Upload New Video', callback_data: 'upload_video' }]);

    if (messageId) {
      return this.editMessage(chatId, messageId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
    }
    return this.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard } });
  }

  private getStatusEmoji(status: string): string {
    switch (status) {
      case 'uploading': return '📤';
      case 'uploaded': return '✅';
      case 'aborted': return '❌';
      case 'expired': return '⏰';
      case 'failed': return '💥';
      default: return '❓';
    }
  }

  private formatDate(timestamp: number): string {
    const date = new Date(timestamp);
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  private formatBytes(bytes: number): string {
    if (bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }

  private async upsertUser(user: TelegramUser): Promise<void> {
    await this.db.createUser({
      telegram_user_id: user.id,
      first_name: user.first_name,
      last_name: user.last_name ?? null,
      username: user.username ?? null,
      language_code: user.language_code ?? null,
      preferred_aspect_ratio: '9:16',
      preferred_caption_style: 'default',
      enable_tighten: 0,
      enable_loudnorm: 0,
    });
  }

  private async sendWelcomeMessage(chatId: number, userId: number): Promise<ApiResponse> {
    const text = `👋 Welcome to <b>Telegram Video Clipper</b>!\n\nUpload long videos from your phone and get them ready for Shorts, Reels, and TikTok.\n\n<i>Powered by Chopify — 100% local, free video clipping.</i>`;
    return this.sendMessage(chatId, text, { parse_mode: 'HTML', reply_markup: this.getMainKeyboard() });
  }

  private getMainKeyboard(): TelegramReplyKeyboardMarkup {
    return {
      keyboard: [
        [{ text: '🎬 Upload Video', web_app: { url: `${this.miniappUrl}/miniapp/upload` } }],
        [{ text: '📂 My Uploads' }],
        [{ text: '✂️ Edit a Clipped Video' }],
        [{ text: '🎞 B-roll Library', web_app: { url: this.miniappUrl + '/miniapp/upload?mode=broll' } }],
        [{ text: '⚙️ Settings' }],
        [{ text: '❓ Help' }],
      ],
      resize_keyboard: true,
      persistent: true,
      one_time_keyboard: false,
    };
  }

  private async sendMessage(chatId: number, text: string, options: Record<string, unknown> = {}): Promise<ApiResponse> {
    const url = `https://api.telegram.org/bot${this.botToken}/sendMessage`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, ...options }),
    });
    const data = await response.json() as { ok: boolean; description?: string };
    return createApiResponse(data.ok, data, data.description);
  }

  private async editMessage(chatId: number, messageId: number, text: string, options: Record<string, unknown> = {}): Promise<ApiResponse> {
    const url = `https://api.telegram.org/bot${this.botToken}/editMessageText`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: messageId, text, ...options }),
    });
    const data = await response.json() as { ok: boolean; description?: string };
    return createApiResponse(data.ok, data, data.description);
  }

  private async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<ApiResponse> {
    const url = `https://api.telegram.org/bot${this.botToken}/answerCallbackQuery`;
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ callback_query_id: callbackQueryId, text }),
    });
    const data = await response.json() as { ok: boolean; description?: string };
    return createApiResponse(data.ok, data, data.description);
  }

  async setWebhook(url: string): Promise<ApiResponse> {
    const webhookUrl = `${url}/telegram/webhook`;
    const response = await fetch(`https://api.telegram.org/bot${this.botToken}/setWebhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: webhookUrl, secret_token: this.webhookSecret }),
    });
    const data = await response.json() as { ok: boolean; description?: string };
    return createApiResponse(data.ok, data, data.description);
  }

  async deleteWebhook(): Promise<ApiResponse> {
    const response = await fetch(`https://api.telegram.org/bot${this.botToken}/deleteWebhook`, { method: 'POST' });
    const data = await response.json() as { ok: boolean; description?: string };
    return createApiResponse(data.ok, data, data.description);
  }

  async setMyCommands(): Promise<ApiResponse> {
    const commands = [
      { command: 'start', description: 'Start the bot and show main menu' },
      { command: 'help', description: 'Show help message' },
      { command: 'settings', description: 'Configure processing preferences' },
      { command: 'uploads', description: 'View your upload history' },
      { command: 'edit', description: 'Edit one of your finished clips' },
      { command: 'cancel', description: 'Cancel a pending campaign edit' },
      { command: 'broll', description: 'Upload footage to the B-roll library' },
      { command: 'whoami', description: 'Show your Telegram user ID' },
    ];
    const response = await fetch(`https://api.telegram.org/bot${this.botToken}/setMyCommands`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commands }),
    });
    const data = await response.json() as { ok: boolean; description?: string };
    return createApiResponse(data.ok, data, data.description);
  }

  async setMenuButton(): Promise<ApiResponse> {
    const response = await fetch(`https://api.telegram.org/bot${this.botToken}/setChatMenuButton`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        menu_button: {
          type: 'web_app',
          text: '🎬 Upload Video',
          web_app: { url: `${this.miniappUrl}/miniapp/upload` },
        },
      }),
    });
    const data = await response.json() as { ok: boolean; description?: string };
    return createApiResponse(data.ok, data, data.description);
  }
}