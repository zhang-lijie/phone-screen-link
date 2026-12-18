// src/app/audio/AudioPlayer.ts
import { PCM_WORKLET_NAME, PCM_WORKLET_SOURCE } from './PcmWorklet';
import { decodeS16LEToFloat32Planar } from './pcmConvert';

export class AudioPlayer {
    // Explicit `| undefined` (matching `configData` below) because
    // `exactOptionalPropertyTypes` is on: stop() clears these back to
    // undefined, which a bare `?:` optional does not permit.
    private audioContext?: AudioContext | undefined;
    private decoder?: AudioDecoder | undefined;
    private workletNode?: AudioWorkletNode | undefined;
    private scriptNode?: ScriptProcessorNode | undefined;
    private gainNode?: GainNode | undefined;
    private outputQueue: Array<{ channels: Float32Array[]; numFrames: number; offset: number }> = [];
    private started = false;
    private workletReady = false;
    private configData?: Uint8Array | undefined;

    constructor(private readonly codec: string) {}

    async start(): Promise<void> {
        if (this.started) return;
        this.started = true;

        const context = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
        this.audioContext = context;

        const worklet = await this.loadWorklet(context);
        // stop() may have run while addModule() was pending. It already tore the
        // context down, so leave without touching the state it reset.
        if (!this.started || this.audioContext !== context) {
            if (context.state !== 'closed') context.close().catch(() => {});
            return;
        }

        this.gainNode = context.createGain();
        this.gainNode.connect(context.destination);
        if (worklet.ok) {
            this.workletNode = new AudioWorkletNode(context, PCM_WORKLET_NAME, {
                outputChannelCount: [2],
            });
            this.workletNode.connect(this.gainNode);
        } else {
            console.warn(
                '[AudioPlayer] AudioWorklet unavailable, using ScriptProcessor:',
                worklet.reason,
            );
            this.startScriptProcessor(context);
        }
        this.workletReady = true;

        // Raw PCM doesn't need a decoder
        if (this.codec === 'raw') return;

        // Configure audio decoder
        this.decoder = new AudioDecoder({
            output: (audioData: AudioData) => {
                this.postDecodedAudio(audioData);
            },
            error: (err: DOMException) => {
                console.error('[AudioPlayer] Decoder error:', err.message);
            },
        });

        this.configureDecoder();
    }

    private configureDecoder(): void {
        if (!this.decoder) return;

        const config: AudioDecoderConfig = {
            codec: this.webCodecsCodecString(),
            sampleRate: 48000,
            numberOfChannels: 2,
        };

        // AAC and FLAC need the config packet as description
        if ((this.codec === 'aac' || this.codec === 'flac') && this.configData) {
            config.description = this.configData;
        }

        // Opus is self-contained; configure immediately
        // AAC/FLAC configure after receiving config packet (configureDecoder called from pushFrame)
        if (this.codec === 'opus' || this.configData) {
            this.decoder.configure(config);
        }
    }

    private webCodecsCodecString(): string {
        switch (this.codec) {
            case 'opus':
                return 'opus';
            case 'aac':
                return 'mp4a.40.2';
            case 'flac':
                return 'flac';
            default:
                return this.codec;
        }
    }

    private postDecodedAudio(audioData: AudioData): void {
        if (!this.workletReady) {
            audioData.close();
            return;
        }
        const numChannels = audioData.numberOfChannels;
        const numFrames = audioData.numberOfFrames;
        const channels: Float32Array[] = [];
        for (let ch = 0; ch < numChannels; ch++) {
            const channelData = new Float32Array(numFrames);
            audioData.copyTo(channelData, { planeIndex: ch, format: 'f32-planar' });
            channels.push(channelData);
        }
        audioData.close();
        this.enqueue(channels, numFrames);
    }

    pushFrame(data: Uint8Array, pts: bigint, isConfig: boolean): void {
        if (this.codec === 'raw') {
            this.pushRawPcm(data);
            return;
        }

        if (isConfig) {
            this.configData = new Uint8Array(data);
            // For AAC/FLAC, (re)configure decoder now that we have the config
            if (this.codec === 'aac' || this.codec === 'flac') {
                this.configureDecoder();
            }
            return;
        }

        if (this.decoder?.state !== 'configured') return;

        this.decoder.decode(
            new EncodedAudioChunk({
                type: 'key',
                timestamp: Number(pts),
                data,
            }),
        );
    }

    /** Raw PCM: convert S16LE samples to Float32 and post directly to worklet. */
    private pushRawPcm(data: Uint8Array): void {
        if (!this.workletReady) return;

        const channelCount = 2;
        const channels = decodeS16LEToFloat32Planar(data, channelCount);
        const framesPerChannel = channels[0]?.length ?? 0;

        this.enqueue(channels, framesPerChannel);
    }

    /**
     * Load the PCM worklet. Returns the failure reason instead of throwing, so
     * the caller can decide whether to fall back (and can stay silent when the
     * player was stopped while the module was loading).
     *
     * Some embedders leave addModule() pending forever instead of rejecting,
     * hence the timeout. The load promise carries its own handlers, so a late
     * rejection after the timeout cannot surface as an unhandled rejection.
     */
    private async loadWorklet(
        context: AudioContext,
    ): Promise<{ ok: true } | { ok: false; reason: string }> {
        const blob = new Blob([PCM_WORKLET_SOURCE], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const load = context.audioWorklet.addModule(url).then(
                () => ({ ok: true as const }),
                (error: unknown) => ({
                    ok: false as const,
                    reason: error instanceof Error ? error.message : String(error),
                }),
            );
            const timeout = new Promise<{ ok: false; reason: string }>((resolve) => {
                timer = setTimeout(
                    () => resolve({ ok: false, reason: 'timed out after 1500ms' }),
                    1500,
                );
            });
            return await Promise.race([load, timeout]);
        } catch (error) {
            // audioWorklet can be missing entirely; a synchronous throw must
            // still end in the fallback path rather than rejecting start().
            return {
                ok: false,
                reason: error instanceof Error ? error.message : String(error),
            };
        } finally {
            if (timer !== undefined) clearTimeout(timer);
            URL.revokeObjectURL(url);
        }
    }

    private startScriptProcessor(context: AudioContext): void {
        const node = context.createScriptProcessor(2048, 1, 2);
        node.onaudioprocess = (event: AudioProcessingEvent): void => {
            const output = event.outputBuffer;
            const frameCount = output.length;
            let written = 0;

            while (written < frameCount && this.outputQueue.length > 0) {
                const block = this.outputQueue[0]!;
                const remaining = block.numFrames - block.offset;
                const toWrite = Math.min(frameCount - written, remaining);
                for (let ch = 0; ch < output.numberOfChannels; ch++) {
                    const src = ch < block.channels.length ? block.channels[ch] : block.channels[0];
                    if (!src) continue;
                    output
                        .getChannelData(ch)
                        .set(src.subarray(block.offset, block.offset + toWrite), written);
                }
                written += toWrite;
                block.offset += toWrite;
                if (block.offset >= block.numFrames) this.outputQueue.shift();
            }

            if (written < frameCount) {
                for (let ch = 0; ch < output.numberOfChannels; ch++) {
                    output.getChannelData(ch).fill(0, written);
                }
            }
        };
        node.connect(this.gainNode!);
        this.scriptNode = node;
    }

    /** Hand decoded PCM to whichever output node is active. */
    private enqueue(channels: Float32Array[], numFrames: number): void {
        if (this.workletNode) {
            this.workletNode.port.postMessage(
                { channels, numFrames },
                channels.map((c) => c.buffer),
            );
            return;
        }
        if (!this.scriptNode) return;
        this.outputQueue.push({ channels, numFrames, offset: 0 });
        while (this.outputQueue.length > 50) this.outputQueue.shift();
    }

    async resume(): Promise<void> {
        const context = this.audioContext;
        if (context?.state !== 'suspended') return;
        await context.resume().catch((error: unknown) => {
            // stop() can close the context while resume() is pending. That is
            // expected during stream replacement and must stay silent.
            if (
                !this.started ||
                this.audioContext !== context ||
                (error instanceof DOMException && error.name === 'InvalidStateError')
            ) {
                return;
            }
            const message = error instanceof Error ? error.message : String(error);
            console.warn('[AudioPlayer] Failed to resume audio:', message);
        });
    }

    setVolume(volume: number): void {
        if (this.gainNode) {
            this.gainNode.gain.value = Math.max(0, Math.min(1, volume));
        }
    }

    /**
     * Tear the player down. Safe to call repeatedly.
     *
     * A single user-initiated stop reaches here twice: `StreamClientScrcpy`
     * calls it directly, and the `demuxer.close()` alongside it triggers a
     * WebSocket `onclose` → `onDisconnected`, which calls it again. A real
     * `AudioContext` rejects a second `close()` with `InvalidStateError:
     * Can't close an AudioContext twice`, and nothing awaits that promise —
     * which is how it surfaced as an uncaught rejection in issue #498.
     *
     * So: guard on state the way the decoder above already did, drop the
     * references so a repeat call has nothing left to act on, and catch the
     * promise in case the browser closed the context out from under us.
     */
    stop(): void {
        if (this.decoder && this.decoder.state !== 'closed') {
            this.decoder.close();
        }
        this.workletNode?.disconnect();
        if (this.scriptNode) {
            this.scriptNode.onaudioprocess = null;
            this.scriptNode.disconnect();
        }
        this.gainNode?.disconnect();
        if (this.audioContext && this.audioContext.state !== 'closed') {
            this.audioContext.close().catch(() => {
                // Already closed elsewhere — nothing to do, and an unhandled
                // rejection here is the exact bug this method is fixing.
            });
        }
        this.decoder = undefined;
        this.workletNode = undefined;
        this.scriptNode = undefined;
        this.gainNode = undefined;
        this.outputQueue = [];
        this.audioContext = undefined;
        this.started = false;
        this.workletReady = false;
        this.configData = undefined;
    }
}
