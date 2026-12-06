import { fixtureArray, fixtureField, fixtureString, fixtureValue, requireFixture } from '../helpers/required-fixture.ts';
import type { createTestRuntime } from '../helpers/runtime.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { LosslessJsonValue } from '../../src/core/json.js';
import type { BinaryLike } from 'node:crypto';
import { listeningPort } from '../helpers/listening-port.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createConnection, createServer, type Socket } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { parseLosslessJson, stringifyNativeJson } from '../../src/core/json.js';
import { errorObservation } from '../helpers/error-observation.ts';

const movie = '22222222222222222222222222222222';
const initialPosition = 123456789n, soughtPosition = 987654321n;
const pressureBytes = 8 * 1024 * 1024;
const maxPressureRequests = 4;
const digest = (bytes: BinaryLike) => createHash('sha256').update(bytes).digest('hex');

async function waitFor<Result>(condition: () => Result, description: string, signal: AbortSignal, timeoutMs = 10000) {
  const deadline = performance.now() + timeoutMs;
  while (!await condition()) {
    signal?.throwIfAborted();
    assert.ok(performance.now() < deadline, description);
    await delay(10, undefined, { signal });
  }
}

type ErrorEvidence = ReturnType<typeof errorObservation>;

interface ProxyObservation {
  openedAt: string;
  errors: ErrorEvidence[];
  clientClosed?: { at: string; hadError: boolean };
  upstreamClosed?: { at: string; hadError: boolean };
  pausedAt?: string;
  resumedAt?: string;
  bytesReadAtPause?: number;
}

async function slowDownlink(origin: string, report: ProxyObservation[]) {
  const target = new URL(origin);
  const connections: { client: Socket; upstream: Socket; observation: ProxyObservation; closed: Promise<void[]> }[] = [];
  const server = createServer(client => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port) });
    const observation: ProxyObservation = { openedAt: new Date().toISOString(), errors: [] };
    report.push(observation);
    const closed = Promise.all([client, upstream].map(socket => new Promise<void>(resolve => {
      socket.once('close', hadError => {
        observation[socket === client ? 'clientClosed' : 'upstreamClosed'] = { at: new Date().toISOString(), hadError };
        resolve();
      });
      socket.on('error', error => observation.errors.push(errorObservation(error)));
    })));
    connections.push({ client, upstream, observation, closed });
    client.pipe(upstream); upstream.pipe(client);
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    origin: `ws://127.0.0.1:${listeningPort(server)}`,
    pause() {
      const connection = connections.at(-1);
      assert.ok(connection && !connection.upstream.destroyed);
      connection.upstream.unpipe(connection.client); connection.upstream.pause();
      connection.observation.pausedAt = new Date().toISOString();
      connection.observation.bytesReadAtPause = connection.upstream.bytesRead;
    },
    resume() {
      for (const connection of connections) if (!connection.upstream.destroyed) {
        connection.observation.resumedAt = new Date().toISOString();
        connection.upstream.pipe(connection.client); connection.upstream.resume();
      }
    },
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
      for (const connection of connections) { connection.client.destroy(); connection.upstream.destroy(); }
      await Promise.all([closed, ...connections.map(connection => connection.closed)]);
      assert.ok(connections.every(connection => connection.client.destroyed && connection.upstream.destroyed));
    }
  };
}

interface RequestObservation {
  route: string;
  actor: string;
  startedAt: string;
  finishedAt?: string;
  status?: number;
  bodyText?: string;
  body?: LosslessJsonValue;
  error?: ErrorEvidence;
}

type CompletedRequest = RequestObservation & { status: number; body: LosslessJsonValue };
type PressureResult = { failed: false; response: CompletedRequest } | { failed: true; error: unknown };
type PressureAttempt = { ordinal: number; startedAt: string; completed: boolean;
  response?: Pick<CompletedRequest, 'status' | 'body'>; error?: ErrorEvidence };
type PressureMessage = { MessageType: unknown; MessageId: unknown; header: unknown; textBytes: number; sha256: string };
type ActorState = { token: string; sessionId: string; userId: string; messages: LosslessJsonValue[];
  socket?: WebSocket; pressureMessages: PressureMessage[] };

type SessionState = {
  Id: string;
  NowPlayingItem?: { Id?: string } | null;
  PlayState?: { MediaSourceId?: string | null; IsPaused?: boolean; PositionTicks?: string | number | bigint | null } | null;
};

interface ScenarioOptions {
  runtime: Pick<Awaited<ReturnType<typeof createTestRuntime>>, 'networkHost' | 'close'>;
  signal: AbortSignal;
  report: object;
  shutdownWhileBlocked?: boolean;
  disconnectCaller?: boolean;
  sessionsWhileBlocked?: boolean;
  readUserData(userId: string, itemId: string): PromiseLike<readonly { PlaybackPositionTicks: bigint; PlayCount: number }[]>;
}

// The proxy changes actual TCP consumption only. Every HTTP operation, WS frame,
// permission check and PostgreSQL lookup still uses the production runtime.
export async function recordSyncPlaySlowConnection({ runtime, signal, report, shutdownWhileBlocked = false, disconnectCaller = false,
  sessionsWhileBlocked = false, readUserData }: ScenarioOptions) {
  const listenerOwner = requireFixture(runtime.networkHost.listeners.find(entry => entry.scheme === 'http'), 'HTTP listener');
  const origin = 'http://127.0.0.1:' + listenerOwner.port;
  const actors: Record<string, ActorState> = {}, sockets: WebSocket[] = [];
  const pendingRequests: Promise<PressureResult>[] = [], cleanupErrors: unknown[] = [];
  Object.assign(report, { requests: [], raw: [], proxy: [], socketErrors: [], writes: [], pressureResponses: [], cleanup: {},
    scope: 'Current Node production PG/HTTP/WS consumer with one paused TCP downlink; not a simultaneous Native capture, WAN or long-duration result.',
    budget: { maxPressureRequests, maxTextBytes: maxPressureRequests * pressureBytes,
      maxPressureControls: sessionsWhileBlocked ? 0 : maxPressureRequests * 5 + Number(disconnectCaller),
      ...(sessionsWhileBlocked ? { maxPlaybackReports: 4, maxPressureReadbacks: 1 } : {}), nativeWaitTimeoutChanged: false } });
  let proxy: Awaited<ReturnType<typeof slowDownlink>> | undefined, keepAlive: NodeJS.Timeout | undefined;
  let failure: unknown, failed = false, closing: Promise<void> | undefined;
  let pressure: Promise<PressureResult> | undefined, callerAbort: AbortController | undefined;
  let pressureOrdinal = 0, observedPhase = 'preparation';
  const authorization = (actor: string) => `MediaBrowser Client="SyncPlayNetwork", Device="Isolated", DeviceId="sync-network-${actor}", Version="1"${actors[actor]?.token ? `, Token="${actors[actor].token}"` : ''}`;
  const request = async (route: string, actor: string, body: unknown, expectedStatus: number | number[], { independent = false, clientSignal }: { independent?: boolean; clientSignal?: AbortSignal } = {}) => {
    const requestSignal = AbortSignal.any([AbortSignal.timeout(independent ? 30000 : 10000),
      ...(!independent && signal ? [signal] : []), ...(clientSignal ? [clientSignal] : [])]);
    const observation: RequestObservation = { route, actor, startedAt: new Date().toISOString() };
    (fixtureValue(report, "requests") as unknown[]).push(observation);
    try {
      const response = await fetch(origin + route, { method: body === undefined ? 'GET' : 'POST', signal: requestSignal,
        headers: { Authorization: authorization(actor), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : stringifyNativeJson(body) });
      const text = await response.text();
      const received = Object.assign(observation, { status: response.status, bodyText: text });
      const parsed = text === '' ? null : response.headers.get('content-type')?.includes('json') ? parseLosslessJson(text) : text;
      const completed = Object.assign(received, { body: parsed });
      if (Array.isArray(expectedStatus)) assert.ok(expectedStatus.includes(response.status), route + ': ' + text);
      else assert.equal(response.status, expectedStatus, route + ': ' + text);
      return completed;
    } catch (error) { observation.error = errorObservation(error); throw error; }
    finally { observation.finishedAt = new Date().toISOString(); }
  };
  const post = (route: string, actor: string, body: { GroupId?: unknown; PlayingQueue?: string[]; StartPositionTicks?: bigint; PlaylistItemId?: unknown; PositionTicks?: bigint; When?: string; IsPlaying?: boolean; Mode?: string } = {}) => request('/SyncPlay/' + route, actor, body, 204);
  const syncMessages = (actor: string, start = 0) => actors[actor].messages.slice(start).filter((message) => (fixtureValue(message, "MessageType") as string).startsWith('SyncPlay'));
  const hasState = (actor: string, start: number, state: string, reason: string) => syncMessages(actor, start).some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'StateUpdate'
    && fixtureValue(message, "Data", "Data", "State") === state && fixtureValue(message, "Data", "Data", "Reason") === reason);
  const connect = async (actor: string) => {
    const wsOrigin = actor === 'slow' ? proxy!.origin : origin.replace('http', 'ws');
    const socket = new WebSocket(`${wsOrigin}/socket?ApiKey=${actors[actor].token}&networkConsumer=${actor}`);
    const messages: LosslessJsonValue[] = []; sockets.push(socket); actors[actor].socket = socket; actors[actor].messages = messages;
    socket.on('error', error => (fixtureValue(report, "socketErrors") as unknown[]).push({ actor, error: errorObservation(error) }));
    socket.on('message', bytes => {
      const message = parseLosslessJson(bytes.toString());
      if ((message! as Record<string, unknown>).MessageType === 'GeneralCommand' && fixtureField((message! as Record<string, unknown>).Data, "Name") === 'DisplayMessage') {
        const text = fixtureValue((fixtureValue(message!, "Data") as Record<string, unknown>).Arguments, "Text");
        const pressureMessage = { MessageType: (message! as Record<string, unknown>).MessageType, MessageId: (message! as Record<string, unknown>).MessageId,
          header: fixtureValue((fixtureValue(message!, "Data") as Record<string, unknown>).Arguments, "Header"), textBytes: Buffer.byteLength((text as Parameters<typeof Buffer.byteLength>[0])), sha256: digest((text as Parameters<typeof digest>[0])) };
        actors[actor].pressureMessages.push(pressureMessage);
        (fixtureValue(report, "raw") as unknown[]).push({ actor, pressureMessage });
      } else { messages.push(message); (fixtureValue(report, "raw") as unknown[]).push({ actor, message }); }
    });
    await once(socket, 'open', { signal });
    await waitFor(() => messages.some(message => (message! as Record<string, unknown>).MessageType === 'ForceKeepAlive'), 'The actual WS handshake must complete.', signal);
  };
  const startKeepAlive = () => {
    keepAlive = setInterval(() => {
      for (const { socket } of Object.values(actors)) if (socket?.readyState === WebSocket.OPEN) {
        socket.send(stringifyNativeJson({ MessageType: 'KeepAlive' })!, (error) => {
          if (error) (fixtureValue(report, "socketErrors") as unknown[]).push({ phase: observedPhase, error: errorObservation(error) });
        });
      }
    }, 10000);
    keepAlive.unref();
  };
  const upgradeObserver = (incoming: IncomingMessage, socket: Duplex) => {
    if (!incoming.url || new URL(incoming.url, 'http://consumer.invalid').searchParams.get('networkConsumer') !== 'slow') return;
    const write = socket.write;
    socket.write = new Proxy(write, {
      apply(target, receiver, args: [chunk: string | Uint8Array, encoding?: BufferEncoding | ((error?: Error | null) => void)]) {
        const accepted = Reflect.apply(target, receiver, args);
        const [chunk, encoding] = args;
        if (observedPhase === 'pressure' && !accepted) (fixtureValue(report, 'writes') as unknown[]).push({ at: new Date().toISOString(),
          bytes: typeof chunk === 'string' ? Buffer.byteLength(chunk, typeof encoding === 'string' ? encoding : 'utf8') : chunk.byteLength,
          accepted, phase: observedPhase, pressureOrdinal });
        return accepted;
      },
    });
    socket.on('drain', () => { if (observedPhase === 'pressure') (((report as { drains: unknown }).drains ??= []) as unknown[]).push({ at: new Date().toISOString() }); });
    socket.once('close', () => { socket.write = write; });
  };
  const listener = listenerOwner.server;
  const requestObserver = (request: IncomingMessage, response: ServerResponse) => {
    const url = request.url;
    if (!url || !/^\/Sessions\/[^/]+\/Message$/u.test(url)) return;
    const observation = { pressureOrdinal, admittedAt: new Date().toISOString(), closed: false };
    (fixtureValue(report, "pressureResponses") as unknown[]).push(observation);
    response.once('close', () => Object.assign(observation, { closed: true, closedAt: new Date().toISOString(),
      writableFinished: response.writableFinished }));
  };
  const recordSessionSubscription = async () => {
    (report as { scope: string }).scope = 'Current Node production PG/HTTP/WS Sessions subscribers under one paused TCP downlink; public playback states consumed by the designated remote UI, without claiming an actual browser or simultaneous Native capture.';
    const subscribers = ['slow', 'observer'] as const;
    (report as { sessions: unknown }).sessions = { targetId: actors.fast.sessionId, subscribers, observations: [], playbackReports: [] };
    const target = (message: LosslessJsonValue) => fixtureField(message, 'MessageType') === 'Sessions'
      ? (fixtureArray(message, 'Data') as SessionState[]).find(session => session.Id === actors.fast.sessionId) : undefined;
    const starts = () => Object.fromEntries(subscribers.map(actor => [actor, actors[actor].messages.length] as const));
    const received = async (actor: string, start: number, phase: string, predicate: (session: SessionState) => boolean) => {
      const match = () => actors[actor].messages.slice(start).map(target).find(session => session && predicate(session));
      await waitFor(() => Boolean(match()), `The ${actor} Sessions subscriber must receive ${phase}.`, signal);
      const session = match();
      (fixtureValue(report, "sessions", "observations") as unknown[]).push({ actor, phase, observedAt: new Date().toISOString(), session });
      return session;
    };
    const playback = <Value>(position: Value, paused: boolean) => ({ ItemId: movie, MediaSourceId: movie, PlaySessionId: '',
      PositionTicks: position, IsPaused: paused, CanSeek: true, PlayMethod: 'DirectPlay' });
    const reportPlayback = async (suffix: string, input: { ItemId: string; MediaSourceId: string; PlaySessionId: string; PositionTicks: bigint; IsPaused?: boolean; CanSeek?: boolean; PlayMethod?: string; Failed?: boolean }) => {
      const initialOperation = { suffix, input, startedAt: new Date().toISOString() };
      const operation: typeof initialOperation & { response?: Awaited<ReturnType<typeof request>> } = initialOperation;
      (fixtureValue(report, "sessions", "playbackReports") as unknown[]).push(operation);
      operation.response = await request('/Sessions/Playing' + suffix, 'fast', input, 204);
      return operation;
    };
    const initial = 6000000000n, resumed = initial + 10000000n, paused = resumed + 10000000n;
    const state = (position: bigint, isPaused: boolean) => (session: SessionState) => session.NowPlayingItem?.Id === movie
      && session.PlayState?.MediaSourceId === movie && session.PlayState.IsPaused === isPaused && session.PlayState.PositionTicks != null
      && (isPaused ? BigInt(session.PlayState.PositionTicks) === position : BigInt(session.PlayState.PositionTicks) >= position);
    const saved = async (phase: string, position: bigint) => {
      const rows = await readUserData(actors.fast.userId, movie);
      (fixtureValue(report, "sessions") as Record<string, Awaited<ReturnType<typeof readUserData>>>)[phase] = rows;
      assert.ok(rows.length > 0, 'The actual PostgreSQL playback rows must exist.');
      assert.ok(rows.every((row) => row.PlaybackPositionTicks === position && row.PlayCount > 0),
        'The accepted playback report must commit its actual resume position.');
    };
    for (const actor of subscribers) {
      const start = actors[actor].messages.length;
      for (const message of [{ MessageType: 'SessionsStart', Data: '100,800' }, { MessageType: 'KeepAlive' }]) {
        await new Promise<void>((resolve, reject) => requireFixture(actors[actor].socket, actor + ' subscriber').send(stringifyNativeJson(message)!, (error) => error ? reject(error) : resolve()));
      }
      // This reply follows SessionsStart on the same real TCP connection.
      // No periodic client keep-alive has been sent before this subscription.
      await waitFor(() => actors[actor].messages.slice(start).some((message) => (message as Record<string, unknown>).MessageType === 'KeepAlive'),
        'The public subscription fence must complete before playback starts.', signal);
    }
    startKeepAlive();
    await request('/Sessions/Capabilities/Full', 'fast', { SupportsMediaControl: true, PlayableMediaTypes: ['Video'],
      SupportedCommands: ['DisplayMessage'] }, 204);
    const baseline = starts();
    await reportPlayback('', playback(initial, true));
    for (const actor of subscribers) {
      const session = await received(actor, baseline[actor], 'initial paused playback', state(initial, true));
      assert.equal(fixtureField(session!, "SupportsRemoteControl"), true);
    }
    // A genuinely paused baseline leaves the native automatic-progress timer
    // intact without creating an unrelated playing-progress batch.
    proxy!.pause(); observedPhase = 'pressure';
    const text = 'S'.repeat(pressureBytes);
    (report as { pressure: unknown }).pressure = { textBytesPerRequest: Buffer.byteLength(text), sha256: digest(text), attempts: [] };
    // Submit a fixed total of 32 MiB. No loop depends on a private buffer size,
    // and no extra publication is needed to manufacture a blocked batch.
    for (pressureOrdinal = 1; pressureOrdinal <= maxPressureRequests; pressureOrdinal++) {
      const ordinal = pressureOrdinal;
      const attempt: PressureAttempt = { ordinal, startedAt: new Date().toISOString(), completed: false };
      (fixtureValue(report, "pressure", "attempts") as unknown[]).push(attempt);
      pressure = request(`/Sessions/${actors.slow.sessionId}/Message`, 'fast',
        { Header: 'Bounded Sessions pressure ' + ordinal, Text: text }, 204, { independent: true })
        .then(response => { attempt.completed = true; attempt.response = { status: response.status, body: response.body }; return { response, failed: false as const }; },
          (error: unknown) => { attempt.completed = true; attempt.error = errorObservation(error); return { error, failed: true as const }; });
      pendingRequests.push(pressure);
      await waitFor(() => (fixtureValue(report, "writes") as Array<Record<string, unknown>>).some((write) => write.pressureOrdinal === ordinal && (fixtureValue(write, "bytes") as number) >= pressureBytes && !write.accepted),
        'Each bounded pressure request must reach an actual backpressured socket write.', signal);
    }
    (fixtureValue(report, "sessions") as { healthyHttpWhileBlocked: unknown }).healthyHttpWhileBlocked = (await request('/Sessions', 'observer', undefined, 200)).body;
    (fixtureValue(report, "pressure") as { blockedOrdinals: unknown[] }).blockedOrdinals = (fixtureValue(report, "pressure", "attempts") as Array<Record<string, unknown>>).filter((attempt) => !attempt.completed).map((attempt) => attempt.ordinal);
    assert.ok((fixtureValue(report, "pressure", "blockedOrdinals", "length") as number) > 0,
      'The explicit TCP pressure budget must leave a real public delivery pending after healthy HTTP readback.');
    for (const attempt of fixtureArray(report, "pressure", "attempts") as PressureAttempt[]) if (attempt.completed) {
      const delivered = await pendingRequests[attempt.ordinal - 1];
      if (delivered.failed) throw delivered.error;
      assert.equal(delivered.response.status, 204);
    }
    const changing = starts();
    await reportPlayback('/Progress', playback(resumed, false));
    await saved('userDataWhileBlocked', resumed);
    // Native sends all eligible connections concurrently within this one batch.
    // Its channel still waits for that batch before processing the next event;
    // resume the downlink before requiring any later playback transition.
    (fixtureValue(report, "sessions") as { healthyWhileBlocked: undefined | { Id: unknown; } }).healthyWhileBlocked = await received('observer', changing.observer, 'resumed playback while another subscriber is blocked', state(resumed, false));
    assert.ok((fixtureValue(report, "pressure", "attempts") as Array<Record<string, unknown>>).some((attempt) => !attempt.completed),
      'Healthy Sessions delivery must finish while the paused downlink still blocks a real HTTP delivery.');
    observedPhase = 'recovery'; proxy!.resume();
    for (const delivered of await Promise.all(pendingRequests)) {
      if (delivered.failed) throw delivered.error;
      assert.equal(delivered.response.status, 204);
    }
    await received('slow', changing.slow, 'resumed playback after TCP recovery', state(resumed, false));
    assert.deepEqual(actors.slow.pressureMessages.map((message) => ({ header: message.header, textBytes: message.textBytes, sha256: message.sha256 })),
      (fixtureValue(report, "pressure", "attempts") as Array<Record<string, unknown>>).map((attempt) => ({ header: 'Bounded Sessions pressure ' + attempt.ordinal, textBytes: pressureBytes, sha256: digest(text) })));
    const pausing = starts();
    await reportPlayback('/Progress', playback(paused, true));
    for (const actor of subscribers) await received(actor, pausing[actor], 'paused playback after recovery', state(paused, true));
    const stopping = starts();
    await reportPlayback('/Stopped', { ItemId: movie, MediaSourceId: movie,
      PlaySessionId: '', PositionTicks: paused, Failed: false });
    for (const actor of subscribers) await received(actor, stopping[actor], 'stopped playback after recovery',
      session => session.NowPlayingItem == null && session.PlayState?.MediaSourceId == null);
    await saved('userDataAfterStop', paused);
  };
  listener.on('upgrade', upgradeObserver);
  listener.on('request', requestObserver);
  try {
    proxy = await slowDownlink(origin, (report as { proxy: ProxyObservation[] }).proxy);
    for (const actor of sessionsWhileBlocked ? ['slow', 'fast', 'observer'] : ['fast', 'slow', 'observer']) {
      const login = await request('/Users/AuthenticateByName', actor,
        { Username: 'CoreFlowAdmin', Pw: 'isolated-core-flow-password' }, 200);
      actors[actor] = { token: fixtureString(login.body, 'AccessToken'), sessionId: fixtureString(login.body, 'SessionInfo', 'Id'),
        userId: fixtureString(login.body, 'User', 'Id'), messages: [], pressureMessages: [] };
      if (actor !== 'observer' || sessionsWhileBlocked) await connect(actor);
    }
    if (sessionsWhileBlocked) await recordSessionSubscription();
    else {
      startKeepAlive();
      const group = (await request('/SyncPlay/New', 'fast', { GroupName: 'TCP downlink recovery' }, 200)).body;
      const groupId = fixtureString(group, 'GroupId');
      (report as { groupId: string }).groupId = groupId;
      await post('Join', 'slow', { GroupId: groupId });
      await post('SetNewQueue', 'fast', { PlayingQueue: [movie, movie], StartPositionTicks: initialPosition });
      await waitFor(() => syncMessages('fast').some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'PlayQueue'), 'The actual queue must reach the active member.', signal);
      const queueMessage = requireFixture(syncMessages('fast').find(message => fixtureField(fixtureValue(message, 'Data'), 'Type') === 'PlayQueue'), 'initial play queue');
      const playlist = fixtureArray(queueMessage, 'Data', 'Data', 'Playlist');
      const firstPlaylistItemId = fixtureString(playlist[0], 'PlaylistItemId');
      const ready = (actor: string) => post('Ready', actor, { PlaylistItemId: firstPlaylistItemId,
        PositionTicks: initialPosition, When: '0001-01-01T00:00:00Z', IsPlaying: false });
      await ready('fast'); await ready('slow');
      await waitFor(() => hasState('fast', 0, 'Playing', 'Ready') && hasState('slow', 0, 'Playing', 'Ready'),
        'Both real clients must reach Playing before the downlink is paused.', signal);
      const starts = Object.fromEntries(['fast', 'slow'].map(actor => [actor, actors[actor].messages.length] as const));
      proxy.pause(); observedPhase = 'pressure';
      const text = 'S'.repeat(pressureBytes);
      (report as { pressure: unknown }).pressure = { textBytesPerRequest: Buffer.byteLength(text), sha256: digest(text), attempts: [] };
      let blocked;
      // A completed socket write may only have reached an OS buffer. Fill that
      // real buffer within a fixed budget; never require equal OS buffer sizes.
      for (pressureOrdinal = 1; pressureOrdinal <= maxPressureRequests; pressureOrdinal++) {
        const attempt: PressureAttempt = { ordinal: pressureOrdinal, startedAt: new Date().toISOString(), completed: false };
        (fixtureValue(report, "pressure", "attempts") as unknown[]).push(attempt);
        callerAbort = new AbortController();
        pressure = request(`/Sessions/${actors.slow.sessionId}/Message`, 'fast',
          { Header: 'Bounded TCP pressure ' + pressureOrdinal, Text: text }, [204, 500], { independent: true, clientSignal: callerAbort.signal })
          .then(response => { attempt.completed = true; attempt.response = { status: response.status, body: response.body }; return { response, failed: false as const }; },
            (error: unknown) => { attempt.completed = true; attempt.error = errorObservation(error); return { error, failed: true as const }; });
        pendingRequests.push(pressure);
        await waitFor(() => (fixtureValue(report, "writes") as Array<Record<string, unknown>>).some((write) => write.pressureOrdinal === pressureOrdinal && (fixtureValue(write, "bytes") as number) >= pressureBytes && !write.accepted),
          'The bounded public message must encounter actual TCP backpressure.', signal);
        const fastStart = actors.fast.messages.length;
        for (const Mode of ['RepeatAll', 'RepeatOne', 'RepeatNone']) await post('SetRepeatMode', 'fast', { Mode });
        await post('Seek', 'fast', { PositionTicks: soughtPosition });
        await post('Pause', 'fast');
        await waitFor(() => syncMessages('fast', fastStart).some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'StateUpdate' && fixtureValue(message, "Data", "Data", "Reason") === 'Pause'),
          'A slow socket must not block the other member controls.', signal);
        const healthy = syncMessages('fast', fastStart);
        assert.deepEqual(healthy.filter((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'PlayQueue').map((message) => fixtureValue((fixtureValue(message, "Data") as Record<string, unknown>).Data, "RepeatMode")),
          ['RepeatAll', 'RepeatOne', 'RepeatNone']);
        assert.deepEqual(healthy.filter((message) => (message as Record<string, unknown>).MessageType === 'SyncPlayCommand').map((message) => [(fixtureValue(message, "Data") as Record<string, unknown>).Command, BigInt(((fixtureValue(message, "Data") as Record<string, unknown>).PositionTicks as Parameters<typeof BigInt>[0]))]),
          [['Seek', soughtPosition]]);
        assert.deepEqual(healthy.filter((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'StateUpdate').map((message) => [fixtureValue((fixtureValue(message, "Data") as Record<string, unknown>).Data, "State"), fixtureValue((fixtureValue(message, "Data") as Record<string, unknown>).Data, "Reason")]),
          [['Waiting', 'Seek'], ['Waiting', 'Pause']]);
        if (!attempt.completed) { blocked = attempt; break; }
        const delivered = await pressure; if (delivered.failed) throw delivered.error;
        assert.equal(delivered.response.status, 204, 'Pressure preparation cannot hide an earlier failed public request.');
      }
      assert.ok(blocked, 'The explicit TCP pressure budget must leave a public delivery blocked while the healthy member receives every control.');
      (fixtureValue(report, "pressure") as { blockedOrdinal: number }).blockedOrdinal = blocked.ordinal;
      if (disconnectCaller) {
        callerAbort!.abort(new Error('The isolated HTTP controller disconnected.'));
        const disconnected = await pressure;
        assert.equal(disconnected!.failed, true);
        await waitFor(() => (fixtureValue(report, "pressureResponses") as Array<Record<string, unknown>>).some((response) => response.pressureOrdinal === blocked.ordinal
          && response.closed && !response.writableFinished), 'The actual HTTP response must observe its client disconnect.', signal);
        assert.equal(requireFixture(actors.slow.socket, 'slow socket').readyState, WebSocket.OPEN);
        (report as { clientDisconnect: { requestRejected: boolean; serverObservedIncompleteResponseClose: boolean; reason: unknown; } }).clientDisconnect = { requestRejected: true, serverObservedIncompleteResponseClose: true,
          reason: errorObservation(disconnected!.error) };
        const afterDisconnect = actors.fast.messages.length;
        await post('SetRepeatMode', 'fast', { Mode: 'RepeatAll' });
        await waitFor(() => syncMessages('fast', afterDisconnect).some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'PlayQueue'
          && fixtureValue(message, "Data", "Data", "RepeatMode") === 'RepeatAll'), 'The healthy member must receive a fresh control after the HTTP client disconnects.', signal);
      }
      (report as { fastWhileBlocked: LosslessJsonValue[] }).fastWhileBlocked = syncMessages('fast', starts.fast);

      if (shutdownWhileBlocked) {
        observedPhase = 'shutdown';
        (report as { shutdown: { startedAt: string; observationBudgetMs: number; completedBeforeDownlinkRecovery: boolean; } }).shutdown = { startedAt: new Date().toISOString(), observationBudgetMs: 10000, completedBeforeDownlinkRecovery: false };
        closing = runtime.close().then(() => { (fixtureValue(report, "shutdown") as { completedBeforeDownlinkRecovery: boolean }).completedBeforeDownlinkRecovery = observedPhase === 'shutdown'; },
          (error: unknown) => { (fixtureValue(report, "shutdown") as { failed: boolean }).failed = true; (fixtureValue(report, "shutdown") as { error: unknown }).error = errorObservation(error); throw error; });
        // Attach a rejection observer immediately, while retaining the actual
        // promise for final cleanup. This timer observes completion only.
        void closing.catch(() => {});
        await waitFor(() => fixtureValue(fixtureValue(report, "shutdown"), "completedBeforeDownlinkRecovery") || fixtureValue(fixtureValue(report, "shutdown"), "failed"),
          'Runtime close must settle before this test recovers the paused downlink.', signal, (fixtureValue(report, "shutdown", "observationBudgetMs") as number));
        assert.equal((fixtureValue(report, "shutdown") as Record<string, unknown>).completedBeforeDownlinkRecovery, true,
          'Runtime close must release a backpressured WS send before HTTP request drain can finish.');
        await closing;
        const cancelled = await pressure; if (cancelled!.failed) throw cancelled!.error;
        assert.equal(cancelled!.response.status, 500);
        assert.equal(cancelled!.response.body, 'Error processing request.');
        (fixtureValue(report, "shutdown") as { listenersClosed: boolean }).listenersClosed = runtime.networkHost.listeners.every((entry) => !entry.server.listening);
        assert.equal((fixtureValue(report, "shutdown") as Record<string, unknown>).listenersClosed, true);
      } else {
        observedPhase = 'recovery'; proxy.resume();
        const delivered = await pressure; if (delivered!.failed && !disconnectCaller) throw delivered!.error;
        await waitFor(() => syncMessages('slow', starts.slow).length === fixtureValue(report, "fastWhileBlocked", "length"),
          'The slow member must receive every queued control after real TCP recovery.', signal);
        (report as { slowAfterRecovery: LosslessJsonValue[] }).slowAfterRecovery = syncMessages('slow', starts.slow);
        const deliveredContent = (messages: unknown[]) => (messages as Array<{ MessageId?: unknown }>).map(({ MessageId, ...message }) => {
          assert.ok(typeof MessageId === 'string' && MessageId.length > 0); return message;
        });
        assert.deepEqual(deliveredContent((fixtureValue(report, "slowAfterRecovery") as unknown[])), deliveredContent((fixtureValue(report, "fastWhileBlocked") as unknown[])));
        assert.deepEqual(actors.slow.pressureMessages.map((message) => ({ header: message.header, textBytes: message.textBytes, sha256: message.sha256 })),
          (fixtureValue(report, "pressure", "attempts") as Array<Record<string, unknown>>).map((attempt) => ({ header: 'Bounded TCP pressure ' + attempt.ordinal, textBytes: pressureBytes, sha256: digest(text) })));
        const beforePause = actors.fast.messages.length;
        for (const actor of ['fast', 'slow'] as const) await post('Ready', actor, { PlaylistItemId: firstPlaylistItemId,
          PositionTicks: soughtPosition, When: '0001-01-01T00:00:00Z', IsPlaying: false });
        assert.equal(fixtureField((await request(`/SyncPlay/${groupId}`, 'observer', undefined, 200)).body, 'State'), 'Paused');
        await waitFor(() => syncMessages('fast', beforePause).some((message) => (message as Record<string, unknown>).MessageType === 'SyncPlayCommand' && (fixtureValue(message, "Data") as Record<string, unknown>).Command === 'Pause'),
          'The actual pause command must establish the retained position.', signal);
        const retainedPosition = BigInt((fixtureValue(syncMessages('fast', beforePause).find((message) => (message as Record<string, unknown>).MessageType === 'SyncPlayCommand' && (fixtureValue(message, "Data") as Record<string, unknown>).Command === 'Pause'), "Data", "PositionTicks") as string | number | bigint | boolean));
        (report as { retainedPositionTicks: bigint }).retainedPositionTicks = retainedPosition;
        const departed = actors.fast.messages.length, oldSocket = requireFixture(actors.slow.socket, 'old slow socket');
        const disconnected = once(oldSocket, 'close'); oldSocket.close(1000, 'Reconnect consumer'); await disconnected;
        await waitFor(() => syncMessages('fast', departed).some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'UserLeft'),
          'The actual old connection must leave the group before reconnect.', signal);
        await connect('slow');
        await post('Pause', 'slow');
        await waitFor(() => syncMessages('slow').some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'NotInGroup'),
          'Reconnecting a session must not restore membership without Join.', signal);
        await post('Join', 'slow', { GroupId: groupId });
        await waitFor(() => syncMessages('slow').some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'PlayQueue'),
          'The rejoined socket must receive the current queue.', signal);
        const rejoined = fixtureValue(fixtureValue(syncMessages('slow').find((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'PlayQueue')!, "Data"), "Data");
        assert.deepEqual(fixtureValue(rejoined, "Playlist"), playlist); assert.equal(BigInt((rejoined as { StartPositionTicks: string | number | bigint | boolean }).StartPositionTicks), retainedPosition);
        await post('Ready', 'slow', { PlaylistItemId: firstPlaylistItemId,
          PositionTicks: retainedPosition, When: '0001-01-01T00:00:00Z', IsPlaying: false });
        (report as { rejoined: unknown }).rejoined = (await request(`/SyncPlay/${groupId}`, 'observer', undefined, 200)).body;
        assert.equal((fixtureValue(report, "rejoined") as Record<string, unknown>).State, 'Paused');
        await post('SetRepeatMode', 'fast', { Mode: 'RepeatAll' });
        await waitFor(() => syncMessages('slow').some((message) => fixtureField((message as Record<string, unknown>).Data, "Type") === 'PlayQueue' && fixtureValue(message, "Data", "Data", "RepeatMode") === 'RepeatAll'),
          'The real rejoined connection must consume fresh controls.', signal);
        (report as { reconnected: { sameToken: boolean; handshakeObserved: boolean; membershipRejoined: boolean; positionTicks: bigint; } }).reconnected = { sameToken: true, handshakeObserved: true, membershipRejoined: true, positionTicks: retainedPosition };
        assert.deepEqual((report as Record<string, unknown>).socketErrors, []);
      }
    }
  } catch (error) { failed = true; failure = error; }
  finally {
    clearInterval(keepAlive); observedPhase = 'cleanup'; proxy?.resume();
    const actions = [
      ['pressure-request', async () => { await Promise.all(pendingRequests); }],
      ['client-sockets', async () => {
        await Promise.all(sockets.map(socket => {
          if (socket.readyState === WebSocket.CLOSED) return;
          const closed = new Promise<void>(resolve => socket.once('close', resolve)); socket.close(1000, 'Consumer cleanup'); return closed;
        }));
      }],
      ['runtime-close', async () => { if (closing) await closing; }],
      ['proxy', async () => { await proxy?.close(); }]
    ] satisfies [unknown, unknown][];
    for (const [name, action] of actions) {
      try { await action(); (fixtureValue(report, "cleanup") as Record<string, boolean>)[name] = true; }
      catch (error) { cleanupErrors.push(error); (fixtureValue(report, "cleanup") as Record<string, unknown>)[name] = errorObservation(error); }
    }
    listener.off('upgrade', upgradeObserver);
    listener.off('request', requestObserver);
    (report as { tokens: unknown }).tokens = Object.values(actors).map(actor => actor.token);
    (report as { closedClientSockets: boolean }).closedClientSockets = sockets.every(socket => socket.readyState === WebSocket.CLOSED);
  }
  if (failed && cleanupErrors.length) throw new AggregateError([failure, ...cleanupErrors], 'SyncPlay network operation and cleanup failed.', { cause: failure });
  if (failed) throw failure;
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'SyncPlay network cleanup failed.', { cause: cleanupErrors[0] });
  return report;
}
