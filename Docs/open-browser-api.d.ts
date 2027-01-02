/** SDK and host contracts. All IDs are opaque and scoped by the service. */
export interface PageHandle {
  workspaceId: string;
  pageId: string;
}

export interface WorkspaceInfo {
  pendingDialogs?: Array<{dialogId:string;pageId:string;documentId:string;origin:string;operationId:string;type:'alert'|'confirm'|'prompt';message:string}>;
  workspaceId: string;
  profileId: string;
  name: string;
  /** Creator's display label, independent of access control. */
  agentName: string;
  mode: 'agent' | 'transferring' | 'human';
  controlGeneration: string;
  security:{inputGuard:'native'|'fallback'|'off'|'unavailable'|'not_required'};
  scope:'workspace'|'single_tab';
  pageAvailability:'managed'|'closed'|'unregistered'|'sync_pending';
  nextAction:'wait_for_sync'|'reattachPage'|'request_tab_selection'|'wait_for_agent_control'|'handOff';
  /** Manual takeover is per tab. Use the page generation for page operations. */
  pages: ReadonlyArray<PageHandle & { mode:WorkspaceInfo['mode']; controlGeneration:string; unlockPending?:boolean; readyForAgent:boolean; ownership:'user'|'agent'; syncState:'synced'|'not_required'|'sync_pending'; syncRevision:number; lastSyncedAt:number|null; documentId:string; origin: string; title: string; openerPageId?:string; openedByOperationId?:string }>;
  activity: WorkspaceActivity;
  blockedOrigins?: Array<{origin:string; scope:'resource'|'navigation'|'download'; reason:string; resourceType:string}>;
}

export interface WorkspaceOperation {
  pageId?: string;
  kind: 'open' | 'observe' | 'act' | 'captureVisual' | 'recordVisual' | 'adoptCurrentTab' | 'canvasSnapshot';
  state: OperationReceipt['state'];
  completedSteps: number;
  totalSteps: number;
  dispatchState?: 'waiting'|'dispatched';
  stepKind?: PageAction['kind'];
  phase?: 'queued'|'running'|'actionability'|'dispatching'|'waiting'|'verifying'|'completed'|'cancelled'|'failed'|'outcome_unknown';
  fillOutcome?: 'exact'|'equivalent'|'transformed'|'appended'|'unchanged';
  error?: string;
  navigation?: 'not_committed'|'document_committed'|'same_document';
}

export interface WorkspaceActivity {
  phase: 'idle' | 'needs_credential' | 'needs_human_verification' | OperationReceipt['state'];
  queued: number;
  running: WorkspaceOperation[];
  current: WorkspaceOperation | null;
  recent: WorkspaceOperation | null;
  needsCredential: boolean;
  needsHumanVerification: boolean;
  /** status is 0 when Chromium restored a verification page without a network response. */
  securityChallenge?: { provider: 'cloudflare' | 'google' | string; origin: string; status: number; detectedAt: number };
  /** Only getWorkspace returns request metadata. No credential values are returned. */
  credentialRequest: {
    documentId: string;
    controlGeneration: string;
    origin: string;
    credentialRef: string;
    pageId: string;
    operationId: string;
  } | null;
}

export interface CreateWorkspaceOptions {
  profileId?: string;
  /** Required task name shown in the Agent console and browser tab group. */
  name: string;
  /** Creator display name (up to 80 Unicode code points). Each subagent should supply its own. */
  agentName?: string;
  /** Local tasks without origin lists allow HTTP(S) navigation across sites. Supply allowedOrigins to restrict it. */
  allowedOrigins?: readonly string[];
  resourceOrigins?: readonly string[];
}

export interface OpenOptions extends CreateWorkspaceOptions {
  /** Explicit target URL. The convenience entry uses normal page networking for faithful rendering. */
  url: string;
}

export interface ObserveOptions {
  /** Start with up to 12 controls and 480 characters. Pass only the page handle and cursor to continue. */
  brief?: boolean;
  area?: string;
  locator?: {role:string; name:string; within?: {role:string;name:string}};
  includeFrames?: boolean;
  frameControls?: boolean;
  limit?: number;
  name?: string;
  region?: VisualRect;
  cursor?: string;
}
export type ObservationExpansion = 'geometry'|'background'|'screenshot'|'options';
export interface ExtractOptions {
  mode:'table'|'list'|'article'|'form';
  scope?:'active'|'background'|'all';
  row?:number;
  column?:number;
  offset?:number;
  index?:number;
  limit?:number;
}
export interface ExtractResult {
  mode:ExtractOptions['mode'];
  next?:{row:number;column?:number;offset?:number};
  found:boolean;
  layer:'dialog'|'page';
  rows:string[][];
  truncated:boolean;
}
export interface InspectOptions extends ObserveOptions {
  expand?: ObservationExpansion[];
}
export interface ObservedElement {
  area?: string;
  geometry?: {bounds:VisualRect; hit:boolean; inViewport:boolean; scrollable:boolean};
  ref?: string;
  role: string;
  name: string;
  checked?: boolean|'mixed';
  pressed?: boolean|'mixed';
  selected?: boolean;
  expanded?: boolean;
  valueNow?: number;
  valueMin?: number;
  valueMax?: number;
  level?: number;
  positionInSet?: number;
  setSize?: number;
  orientation?: 'horizontal'|'vertical';
  options?: Array<{label:string; value:string}>;
}
export interface TaskFile { fileId:string; origin:string; name:string; size:number }
export interface WorkspaceDownload extends PageHandle {
  downloadId: string;
  filename: string;
  mimeType: string;
  bytes?: number;
  outputId?: string;
  error?: 'download_failed'|'delivery_failed'|'output_too_large';
  state: 'receiving'|'saving'|'ready'|'cancelled'|'failed'|'kept';
}
export interface OutputManifest {
  id: string;
  expiresAt: number;
  parts: ReadonlyArray<{name:string;mimeType:string;bytes:number}>;
}
export interface OutputChunk {
  outputId: string;
  part: {name:string;mimeType:string;bytes:number};
  offset: number;
  bytes: number;
  nextOffset: number|null;
  done: boolean;
  data: string;
}
interface CanvasAccess {
  visualStatus:string;
  visual?:'captureVisual';
}
export interface PageObservation extends PageHandle {
  data?:ExtractResult;
  overview?: {visibility?:'visible'|'hidden'; title:string; viewport:{width:number;height:number}; layer:'dialog'|'page';
    areas?:Array<{name:string;controls:number}>; controls?:number; partial?:boolean; alerts?:string[];
    expand:ObservationExpansion[]; headings?:string[]; hasFrames?:boolean; dialogOverflow?:boolean};
  background?: {text:string; truncated:boolean};
  screenshot?: VisualFrame;
  screenshotError?: string;
  canvas?:CanvasAccess & {inspect:'canvasSnapshot'};
  /** Unique identifier for this observation payload. */
  observationId: string;
  documentId: string;
  /** Changes whenever workspace control changes hands, even without navigation. */
  controlGeneration: string;
  text: string;
  /** Read-only delegates receive role/name without actionable refs. */
  elements: ReadonlyArray<ObservedElement>;
  foreground?: {role:string;name:string;bounds:VisualRect};
  /** Browser PDF viewer status when the page does not expose PDF semantics. */
  document?: {kind:'pdf';status:'loading'|'unsupported'|'parse_failed'|'need_download'|'need_ocr';contentType?:string;origin?:string;nextAction:'wait'|'download';reason:'browser_pdf_viewer'};
  match?: {status:'unique'|'ambiguous'|'missing';count:number;candidates:Array<{role:string;name:string;within?:{role:string;name:string}}>};
  truncated?: boolean;
  nextCursor?: string;
  frames?: Array<{origin:string; text:string; frameId?:string; documentId?:string; elements?:ObservedElement[]}>;
  blockedRequests?: Array<{origin:string; resourceType:string; reason:string}>;
}

export interface VisualRect {x:number; y:number; width:number; height:number}
export type SpatialAction = {type:'keyUp'} | {x:number;y:number} & (
  {type:'keyDown';key:string;holdMs:number} | {type:'keyRenew';holdId:string;holdMs:number} |
  {type:'click'|'hover'|'tap'} | {type:'drag';toX:number;toY:number} |
  {type:'scroll';deltaX:number;deltaY:number} | {type:'key';keys:string[];holdMs?:number} | {type:'text';text:string});
export interface VisualFrame extends PageHandle {
  frameId:string;documentId:string;controlGeneration:string;origin:string;mimeType:'image/png';data:string;
  clip:VisualRect;viewport:{width:number;height:number};pixelWidth:number;pixelHeight:number;scale:number;zoom:number;deviceScaleFactor:number;
}
export interface ConsoleEntry {
  sequence: number;
  documentId: string;
  /** Console method type, or `error` for an uncaught JavaScript exception. */
  type: string;
  text: string;
  args: readonly string[];
  location: {url:string; lineNumber:number; columnNumber:number};
  timestamp: number;
}
export type PageAction =
  | {kind:'upload';ref:string;fileId:string}
  | {kind:'spatial';frameId:string;action:SpatialAction}
  | { kind:'setChecked'; ref:string; checked:boolean }
  | { kind: 'select'; ref:string; value:string }
  | ({ kind:'wait'; timeoutMs?:number } & ({text:string}|{url:string}|{element:Pick<ObservedElement,'role'|'name'|'checked'|'pressed'|'expanded'|'selected'>}|{absent:{role:string;name:string}}|{navigation:'commit'}|{download:{state:'kept';filename?:string}}))
  | { kind: 'click'; ref: string }
  | { kind: 'doubleClick'|'hover'; ref: string }
  | { kind: 'press'; ref: string; key: string }
  | { kind: 'scroll'; ref: string; deltaX?: number; deltaY: number }
  | { kind: 'drag'; ref: string; toRef: string }
  | { kind: 'fill'; ref: string; value: string }
  /** The host resolves the credential for the authorized workspace and origin. */
  | { kind: 'fillCredential'; ref: string; credentialRef: string };

export type WorkflowTarget = {role:string;name:string;within?:{role:string;name:string}};
export type WorkflowStep =
  | {kind:'click';target:WorkflowTarget}
  | {kind:'press';target:WorkflowTarget;key:string}
  | {kind:'upload'|'fillCredential';target:WorkflowTarget;binding:string}
  | {kind:'expect';target:WorkflowTarget;state?:Pick<ObservedElement,'checked'|'pressed'|'expanded'|'selected'>;timeoutMs?:number};
export type WorkflowStepV2 = WorkflowStep
  | {kind:'fill'|'select';target:WorkflowTarget;value:string}
  | {kind:'setChecked';target:WorkflowTarget;checked:boolean}
  | {kind:'extract';extract:ExtractOptions}
  | {kind:'paginate';extract:ExtractOptions;next:WorkflowTarget;maxPages:number};
export interface WorkflowRequest {
  documentId:string;
  controlGeneration:string;
  operationId:string;
  waitMs?:number;
  workflow:{version:1;origin:string;steps:readonly WorkflowStep[]} | {version:2;origin:string;steps:readonly WorkflowStepV2[]};
  bindings?:Record<string,string>;
  /** Wall-clock budget shared by queueing and execution, up to 60 seconds. */
  timeoutMs?: number;
}

export type OperationDiagnostic = {version:1;state:string;phase?:OperationReceipt['phase'];totalSteps?:number;completedSteps:number;dispatchRecorded:boolean;category:string;nextAction:string};
export interface OperationReceipt {
  diagnostic?:OperationDiagnostic;
  pageId?:string;
  /** Live verification on this page. The original submission outcome still applies. */
  needsHumanVerification?:true;
  nextAction?:'handOff'|'wait_for_agent_control';
  operationId: string;
  state: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed' | 'outcome_unknown';
  /** Durable execution phase for recovery and progress display. */
  phase?: 'queued'|'running'|'actionability'|'dispatching'|'waiting'|'verifying'|'completed'|'cancelled'|'failed'|'outcome_unknown';
  totalSteps?: number;
  stepKind?: PageAction['kind'];
  completedSteps: number;
  fillOutcome?: 'exact'|'equivalent'|'transformed'|'appended'|'unchanged';
  navigation?: 'not_committed'|'document_committed'|'same_document';
  error?: string;
  obstruction?:{targetBounds:{x:number;y:number;width:number;height:number};element:string;inDialog:boolean;inputGuard:string;cause:'foreground_dialog'|'element_intercepts_pointer'|'unknown';nextAction:'inspect_dialog'|'observe_target';obstructionBounds?:{x:number;y:number;width:number;height:number};dialogBounds?:{x:number;y:number;width:number;height:number}};
  pages?:ExtractResult[];
  stopReason?:'unconfirmed'|'truncated'|'dialog'|'empty'|'no_next'|'max_pages'|'extracted';
  observation?: PageObservation;
  download?: {state:'kept';downloadId:string;outputId:string};
  delta?: {textPartial?:boolean;alerts?:string[];layer?:'dialog'|'page';changed?: ObservedElement[]; textChanged:boolean; text?:string; added:Array<{role:string;name:string}>; removed:Array<{role:string;name:string}>};
  /** Set when observeAfter could not reuse the pre-action document or cursor scope. */
  scopeStatus?: 'scope_changed';
  scopeChanged?: boolean;
  /** Bounded, redacted post-action result retained for recovery and history. */
  outcome?: {after: {documentId:string;verifiedAt:string;textPartial?:boolean;alerts?:string[];layer?:'dialog'|'page';textChanged?:boolean;text?:string;
    changed?:ObservedElement[];added:Array<{role:string;name:string}>;removed:Array<{role:string;name:string}>}};
  dialogIds?: string[];
  openedPageIds?: string[];
  keptPageIds?: string[];
  closedPageIds?: string[];
  /** Included with credential_required to identify which reference to bind. */
  credentialRef?: string;
}

/** Each entry pairs an operation's input with its result. */
interface WorkspaceOperations {
  getWorkspace: [{workspaceId:string;profileId?:string} | Record<string,never>, WorkspaceInfo | WorkspaceInfo[]];
  createWorkspace: [CreateWorkspaceOptions, WorkspaceInfo];
  listOrdinaryTabs: [Record<string,never>, Array<{tabId:string; title:string; origin:string}>];
  moveTabToWorkspace: [{workspaceId:string;tabId:string}, PageHandle];
  adoptCurrentTab: [{workspaceId:string;adoptionToken:string}, PageHandle];
  reattachPage: [PageHandle & {waitMs?:number;activate?:{documentId:string;controlGeneration:string}}, PageObservation];
  grantOrigin: [{workspaceId:string;controlGeneration:string;origin:string;scope:'resource'|'navigation'|'download'}, unknown];
  handOff: [{workspaceId:string}, WorkspaceInfo];
  previewFinish: [{workspaceId:string;keepPageIds:string[]}, {previewId:string; keptPageIds:string[]; closedPageIds:string[]}];
  finishWorkspace: [{workspaceId:string;keepPageIds:string[];operationId:string;previewId?:string}, OperationReceipt];
  closeWorkspace: [{workspaceId:string}, { workspaceId: string; closed: true }];
}

interface PageOperations {
  recordVisual: [PageHandle & ({action:'start';durationMs?:number;fps?:number;audio?:boolean} |
    {action:'status'|'stop';recordingId:string}), PageHandle & {recordingId:string; fps:number; audio:boolean;
    state:'recording'|'stopping'|'completed'|'failed'; durationMs?:number; outputId?:string;
    mimeType?:'video/mp4'; bytes?:number; frames?:number; error?:string}];
  captureVisual: [PageHandle & {region?:VisualRect;ref?:string;liveCanvas?:boolean}, VisualFrame];
  canvasSnapshot: [PageHandle, PageHandle & {documentId:string; controlGeneration:string; snapshotVersion:string;
    adapter:'react-flow'|'chat'|'open-browser-canvas-bridge'|'unsupported'; semanticStatus:'available'|'unsupported';
    surfaces?:Array<{label:string;bounds:VisualRect}>; reason?:'canvas_without_semantic_adapter'|'no_supported_markup';
    fallback?:CanvasAccess & {dom:'observe'}; nodes:Array<{id:string; label:string; selected:boolean}>;
    edges:Array<{id:string; label:string; selected:boolean; source?:string; target?:string}>; messages:Array<{role:string; text:string}>;
    attachments:Array<{label:string}>; truncated:boolean}];
  respondDialog: [PageHandle & {controlGeneration:string;dialogId:string;accept:boolean;text?:string}, {dialogId:string;accepted:boolean}];
}

interface FilesOperations {
  exportDataset:[PageHandle & {operationId:string;format:'json'|'csv'}, {output:OutputManifest;rowCount:number;truncated:boolean}];
  prepareUpload: [PageHandle & {origin:string;documentId:string;controlGeneration:string} &
    ({outputId:string}|{name:string;data:string;mimeType?:string}), TaskFile];
  listUploads: [{workspaceId:string}, TaskFile[]];
  listDownloads: [{workspaceId:string}, WorkspaceDownload[]];
  cancelDownload: [{workspaceId:string;downloadId:string}, WorkspaceDownload];
  listOutputs: [{workspaceId:string}, OutputManifest[]];
  readOutput: [{workspaceId:string;outputId:string;partName?:string;offset?:number;limit?:number}, OutputChunk];
}

interface ActivityOperations {
  capabilities: [{probeBrowser?:boolean}, {connection?:{service:'ready';browser:'ready'|'unavailable';engineVersion?:string;externalCUA:'unverified'};version:number;contractVersion?:number;packageVersion?:string;runtime?:'native-cdp'|string;packaged?:boolean;buildProfile?:'stable'|'dev'|string;methods?:readonly string[];limits?:Readonly<Record<string,number>>;privacy?:{
    profile:'strict'|'compatibility'|string;
    telemetry:'disabled';
    chromiumServices:'reduced'|'compatibility';
    taskNetwork:'explicit-origins';
    diagnostics:'redacted';
    credentials:'memory-scoped';
  };visual:{enabled:boolean;actions:readonly string[]}}];
  getOperation: [{workspaceId:string;operationId:string;waitMs?:number;diagnostic?:boolean}, OperationReceipt];
  cancelOperation: [{workspaceId:string;operationId:string}, OperationReceipt];
  listOperations: [{workspaceId:string;after?:number;limit?:number}, {operations:OperationReceipt[];nextCursor:number|null}];
  waitForEvent: [{workspaceId:string;after:number;kind:'page_bound';timeoutMs?:number} | PageHandle & {after:number;kind:'dialog'|'download'|'popup';operationId?:string;timeoutMs?:number}, {event:null|{sequence:number;kind:string;state:string;pageId:string;resourceId:string;operationId?:string};nextCursor:number}];
  listEvents: [{workspaceId:string;after?:number;limit?:number;cursorOnly?:never} | {workspaceId:string;cursorOnly:true;after?:never;limit?:never}, {
    events:Array<{sequence:number;kind:string;state:string;actorId?:string;operationId?:string;completedSteps?:number;pixelWidth?:number;pixelHeight?:number}>;
    nextCursor:number;
  }];
  listConsole: [PageHandle & {after?:number;limit?:number}, {workspaceId:string;pageId:string;documentId:string;entries:readonly ConsoleEntry[];nextCursor:number|null}];
  getRecoverySummary: [{workspaceId:string;after?:number;objectsAfter?:number;limit?:number}, {
    workspaceId:string; mode:WorkspaceInfo['mode']|'unavailable'; closeReason?:'explicit_close'|'idle_timeout'|'finished'|'service_shutdown'|'open_failed'|'unknown'; pages:Array<{pageId:string;origin?:string;next:'observe'|'handle_unavailable'|'handOff'|'wait_for_agent_control'; lastDisposition?:'released'|'closed'; pageAvailability:'managed'|'restorable'|'unregistered'|'closed'; nextAction:WorkspaceInfo['nextAction']}>;
    deliveries:Array<{downloadId:string}>; outputs:Array<{outputId:string}>; operations:Array<OperationReceipt & {next:'verify_site'|'poll'|'already_completed'|'inspect_receipt'}>;
    nextCursor:number|null; nextObjectCursor:number|null;
  }];
  exportWorkspaceHistory: [{workspaceId:string;operationsAfter?:number;eventsAfter?:number;limit?:number;maxItems?:number}, {
    schemaVersion:1; workspaceId:string; exportedAt:string; retention:{retentionDays:number};
    range:{operationsAfter:number;eventsAfter:number;limit:number;maxItems:number};
    operations:Array<Pick<OperationReceipt,'operationId'|'pageId'|'state'|'phase'|'totalSteps'|'stepKind'|'completedSteps'|'error'|'fillOutcome'|'navigation'|'keptPageIds'|'closedPageIds'> & {outcome?: {after: Pick<NonNullable<OperationReceipt['outcome']>['after'],'documentId'|'verifiedAt'|'textChanged'|'changed'|'added'|'removed'>}}>;
    events:Array<{sequence:number;kind:string;state:string;actorId?:string;operationId?:string;completedSteps?:number;pixelWidth?:number;pixelHeight?:number;pageId?:string;resourceId?:string}>;
    nextOperationsCursor:number|null; nextEventsCursor:number|null; truncated:boolean;
  }];
}

interface CallOptions { signal?: AbortSignal }
export interface ToolSchema { name:string; description:string; inputSchema:Record<string,unknown> }
type RequestFor<T> = {
  [K in keyof T]: T[K] extends [infer Input, unknown]
    ? { method:K; describe?:false } & ({} extends Input ? { params?:Input } : { params:Input })
    : never
}[keyof T];
interface Group<T> {
  (input:{method:keyof T; describe:true}, options?:CallOptions): Promise<ToolSchema>;
  <R extends RequestFor<T> & {method:keyof T}>(input:R, options?:CallOptions):
    Promise<R extends {method:'getWorkspace'} ? (R extends {params:{workspaceId:string}} ? WorkspaceInfo : WorkspaceInfo[])
      : R extends {method:'listEvents';params:{cursorOnly:true}} ? {nextCursor:number}
      : T[R['method']] extends [unknown,infer Result] ? Result : never>;
}

/** The SDK, CLI, MCP and local service share these seven tools. */
export interface OpenBrowserV1 {
  open(input: (OpenOptions & {workspaceId?:never}) | {workspaceId:string;url:string;name?:never;pageId?:never} | {workspaceId:string;url:string;pageId:string;documentId:string;controlGeneration:string}, options?: CallOptions): Promise<PageHandle>;
  observe(input: PageHandle & {extract:ExtractOptions}, options?:CallOptions): Promise<PageObservation & {data:ExtractResult}>;
  observe(input: PageHandle & InspectOptions, options?: CallOptions): Promise<PageObservation>;
  /** Offline schema only. wait and spatial describe one actions[] item. */
  act(input:{describe:'all'|'workflow'|'wait'|'spatial'}, options?:CallOptions): Promise<ToolSchema>;
  act(input: PageHandle & ObserveOptions & {
    operationId:string; actions:readonly PageAction[]; observeBefore:true; waitMs?:number;
    documentId?:never; controlGeneration?:never; workflow?:never; observeAfter?:'full'|'delta'; timeoutMs?:number;
  }, options?:CallOptions): Promise<{observation:PageObservation;receipt:OperationReceipt}>;
  act(input: PageHandle & WorkflowRequest & {actions?:never;observeBefore?:never}, options?:CallOptions): Promise<OperationReceipt>;
  act(input: PageHandle & {
    observeBefore?:never;
    workflow?:never;
    waitMs?:number;
    operationId: string;
    documentId: string;
    controlGeneration: string;
    actions: readonly PageAction[];
    observeAfter?: 'full'|'delta';
    /** Wall-clock budget shared by queueing and execution, up to 60 seconds. */
    timeoutMs?: number;
  }, options?: CallOptions): Promise<OperationReceipt>;
  workspace: Group<WorkspaceOperations>;
  page: Group<PageOperations>;
  files: Group<FilesOperations>;
  activity: Group<ActivityOperations>;
}

/** Trusted host requests use the service's flat params objects. */
export interface OpenBrowserHostV1 {
  grantUpload(params:PageHandle & {origin:string;documentId:string;controlGeneration:string;name:string;mimeType?:string;data:string}):Promise<{fileId:string}>;
  revokeUpload(params:{workspaceId:string;fileId:string}):Promise<{revoked:true}>;
  respondDialog(params:PageHandle & {controlGeneration:string;dialogId:string;accept:boolean;text?:string}):Promise<{dialogId:string;accepted:boolean}>;
  keepDownload(params:{workspaceId:string;downloadId:string}):Promise<{download:WorkspaceDownload;path:string;output:OutputManifest}>;
  pageLocation(page: PageHandle): Promise<{ url: string; canGoBack: boolean; canGoForward: boolean }>;
  pageNavigate(params: PageHandle & ({ action: 'go'; url: string } | { action: 'back' | 'forward' | 'reload' })):
    ReturnType<OpenBrowserHostV1['pageLocation']>;
  pageNew(params: { workspaceId: string; url: string }): Promise<PageHandle>;
  pageFrame(params: PageHandle & { width?: number; height?: number }): Promise<{
    data: string; width: number; height: number; documentId: string; controlGeneration: string; title: string;
  }>;
  pageInput(params: PageHandle & { documentId: string; controlGeneration: string; event:
    | { type: 'mouseDown' | 'mouseUp' | 'mouseMove'; x: number; y: number; button?: 'left' | 'middle' | 'right'; clickCount?: number }
    | { type: 'wheel'; x: number; y: number; deltaX: number; deltaY: number }
    | { type: 'keyDown' | 'keyUp'; key: string }
    | { type: 'text'; text: string }
  }): Promise<{ accepted: true }>;
  closePage(page: PageHandle): Promise<PageHandle & { closed: true }>;
  previewPage(page: PageHandle): Promise<Omit<PageObservation, 'elements'>>;
  showPage(page: PageHandle): Promise<PageHandle>;
  takeControl(params: { workspaceId: string; pageId?: string; controlGeneration?: string }): Promise<WorkspaceInfo>;
  returnToAgent(params: { workspaceId: string; pageId?:string; controlGeneration?: string }): Promise<WorkspaceInfo & {observation?:PageObservation;pageError?:{pageId:string;code:string}}>;
  grantOrigin(params:{workspaceId:string;controlGeneration:string;origin:string;scope:'resource'|'navigation'|'download'}):Promise<unknown>;
  resolveCredential(params:PageHandle & {documentId:string;controlGeneration:string;operationId:string;origin:string;credentialRef:string;value:string}):Promise<{credentialRef:string;saved:true}>;
  setCredential(params: {
    workspaceId: string;
    origin: string;
    credentialRef: string;
    value: string;
  }): Promise<{ credentialRef: string; saved: true }>;
}
