/**
 * packages/control/index.mjs —— 控制层模块入口（Phase 0B 账本/只读查询 + Phase 1A 控制器/租约）
 *
 * 业务只从这里 import，不直接依赖文件布局。
 * Phase 1A 只导出 Controller 核心（任务账本/租约/恢复/事件）；bin 接线与 HMI 命令属于 Phase 1B。
 */
export {
  DEFAULT_RUNS_DIR,
  RUN_FILE,
  EVENTS_FILE,
  EVIDENCE_FILE,
  MAX_STRING_LENGTH,
  createRunId,
  createJournal,
  sanitizeForJournal
} from './journal.mjs';

export {
  TASK_STATUS,
  TASK_STATUSES,
  TERMINAL_STATUSES,
  ACTIVE_STATUSES,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_LEASE_TTL_MS,
  isKnownStatus,
  isActiveStatus,
  isTerminalStatus,
  canClaim,
  isLeaseExpired,
  leaseExpiry,
  expiryOutcome
} from './lease.mjs';

export {
  CONTROL_FILE,
  STATE_VERSION,
  createController
} from './controller.mjs';

export {
  DEFAULT_WORKER_ID,
  controllerModeEnabled,
  isIrreversibleTask,
  prepareControllerTasks,
  createControlledTaskRunner,
  runControlledTasks
} from './worker.mjs';

export {
  DEFAULT_EVENTS_LIMIT,
  DEFAULT_EVIDENCE_LIMIT,
  DEFAULT_RUNS_LIMIT,
  readJsonFile,
  readJsonl,
  summarizeEvents,
  listRuns,
  readLatestRun
} from './read-model.mjs';

export {
  ALARM_SEVERITIES,
  DEFAULT_ALARM_FILE,
  createAlarmStore
} from './alarms.mjs';

export {
  DEFAULT_PERMIT_FILE,
  DEFAULT_PERMIT_TTL_MS,
  createPermitStore
} from './permits.mjs';

import * as journal from './journal.mjs';
import * as lease from './lease.mjs';
import * as controller from './controller.mjs';
import * as readModel from './read-model.mjs';
import * as worker from './worker.mjs';
import * as alarms from './alarms.mjs';
import * as permits from './permits.mjs';

export default { ...journal, ...lease, ...controller, ...readModel, ...worker, ...alarms, ...permits };
