export type AudioSource = 'drive_mix' | 'drive_tracks' | 'local';
export type AudioInfo = { audio_source?: AudioSource; playback_ticket?: string | null; meeting_id: string; path: string; start: number; end: number; duration: number; edit_version: number; channel: string };
export type PlaybackState = { audio_source?: AudioSource; id: string | null; status: 'idle' | 'loading' | 'playing' | 'paused' | 'ended' | 'error'; position: number; start: number; end: number; speed: number; channel: string; error: string | null };
export type PlaybackRequest = { id: string; position?: number; speed?: number; channel?: string; playing?: boolean };
export const emptyPlayback = (): PlaybackState => ({ id: null, status: 'idle', position: 0, start: 0, end: 0, speed: 1, channel: 'both', error: null });
export type AudioPort = Pick<HTMLAudioElement, 'src' | 'currentTime' | 'playbackRate' | 'paused' | 'readyState' | 'play' | 'pause' | 'load' | 'addEventListener' | 'removeEventListener'>;

// Human controls and agent requests call this same controller.
export class PlaybackController {
  state = emptyPlayback();
  private generation = 0;
  private pending: { abort: AbortController; ready: Promise<AudioInfo> } | null = null;
  private intent: { position?: number; playing: boolean } = { playing: false };
  private observed: { id: string | null; version: number } | null = null;
  private audio: AudioPort;
  private resolve: (id: string, channel: string) => Promise<AudioInfo>;
  private source: (path: string) => string;
  private changed: (state: PlaybackState) => void;
  private preview: AudioInfo | null = null;
  private release?: (id: string, ticket: string) => void;
  private dispose(info: AudioInfo | null) {
    if (info?.playback_ticket) this.release?.(info.meeting_id, info.playback_ticket);
  }
  constructor(audio: AudioPort, resolve: (id: string, channel: string) => Promise<AudioInfo>, source: (path: string) => string, changed: (state: PlaybackState) => void, release?: (id: string, ticket: string) => void) {
    this.release=release;this.audio=audio;this.resolve=resolve;this.source=source;this.changed=changed;
    audio.addEventListener('timeupdate', () => { if (this.state.id && !this.pending && this.state.status !== 'error') this.update({ position: Math.min(this.state.end, this.state.start + audio.currentTime) }); });
    audio.addEventListener('ended', () => { if (this.state.id && !this.pending) this.update({ status: 'ended', position: this.state.end }); });
    audio.addEventListener('error', () => { if (this.state.id && this.state.status !== 'loading') this.update({ status: 'error', error: 'Audio could not play. Try reopening the recording.' }); });
  }
  private update(patch: Partial<PlaybackState>) { this.state = { ...this.state, ...patch }; this.changed({ ...this.state }); }
  observeRecording(id: string | null, version: number) {
    const previous = this.observed;
    this.observed = { id, version };
    // Opening a different recording must not cancel the playback request that opened it.
    if (previous?.id === id && previous.version !== version && this.state.id === id) this.close();
  }
  close() {
    ++this.generation;
    this.pending?.abort.abort();
    this.pending = null;
    this.audio.pause();
    this.audio.src = '';
    this.dispose(this.preview); this.preview = null;
    this.state = emptyPlayback();
    this.changed({ ...this.state });
  }

  private async load(id: string, channel: string, signal: AbortSignal) {
    const info = await this.resolve(id, channel);
    if (signal.aborted) { this.dispose(info); return info; }
    this.dispose(this.preview); this.preview=info;
    await new Promise<void>((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        this.audio.removeEventListener('loadedmetadata', ready);
        this.audio.removeEventListener('error', failed);
        signal.removeEventListener('abort', ready);
      };
      const ready = () => { clear(); resolve(); };
      const failed = () => { clear(); reject(new Error('Audio could not load. Press Play to retry.')); };
      const timer = setTimeout(failed, 20000);
      this.audio.addEventListener('loadedmetadata', ready);
      this.audio.addEventListener('error', failed);
      signal.addEventListener('abort', ready);
      this.audio.src = this.source(info.path);
      this.audio.load();
    });
    return info;
  }

  async set(request: PlaybackRequest) {
    const sameMeeting = request.id === this.state.id;
    const speed = request.speed ?? this.state.speed;
    const channel = request.channel ?? (sameMeeting ? this.state.channel : 'both');
    if (!Number.isFinite(speed) || speed < 0.5 || speed > 3 || !['both','me','remote'].includes(channel)) throw new Error('Choose a speed from 0.5 to 3 and a valid audio channel.');
    if (request.position !== undefined && (!Number.isFinite(request.position) || request.position < 0)) throw new Error('Choose a valid playback time.');

    const reload = !sameMeeting || channel !== this.state.channel || this.state.status === 'error';
    const previousPosition = this.pending ? this.intent.position : this.state.position;
    const position = request.position ?? (sameMeeting ? previousPosition : undefined);
    const playing = request.playing ?? (sameMeeting && (this.pending ? this.intent.playing : this.state.status === 'playing'));
    const generation = ++this.generation;
    this.intent = { position, playing };
    try {
      if (reload) {
        this.pending?.abort.abort();
        this.audio.pause();
        const abort = new AbortController();
        this.pending = { abort, ready: this.load(request.id, channel, abort.signal) };
      }
      if (this.pending) {
        this.update({ id: request.id, status: 'loading', audio_source: undefined, channel, speed, position: position ?? 0, error: null });
        const info = await this.pending.ready;
        if (generation !== this.generation) return;
        this.pending = null;
        this.update({ start: info.start, end: info.end, audio_source: info.audio_source });
      }
      const target = position ?? this.state.start;
      if (target < this.state.start || target > this.state.end) throw new Error('That time is outside the trimmed recording.');
      if (request.position !== undefined || this.state.status === 'loading') this.audio.currentTime = target - this.state.start;
      this.audio.playbackRate = speed;
      this.update({ speed, position: target, error: null });
      if (playing) {
        await this.audio.play();
        if (generation === this.generation) this.update({ status: 'playing' });
      } else {
        this.audio.pause();
        this.update({ status: 'paused' });
      }
    } catch (error) {
      if (generation !== this.generation) return;
      this.pending = null;
      this.update({ status: 'error', error: error instanceof Error ? error.message : typeof error === 'string' ? error : 'Playback failed. Press Play to retry.' });
      throw error;
    }
  }
}
