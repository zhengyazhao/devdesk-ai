// AI completion belongs to the inbox. Only source sync can close a business item.
const legacyReasons = new Set(['已结束', '已完成', '确认完成', '已验收']);
const closedOA = new Set(['completed', 'reassigned', 'terminated']);

export function sourceClosed(task) {
  return task.source === 'azure' ? Boolean(task.azureCompleted)
    : task.source === 'dingtalk' && closedOA.has(task.externalState);
}

export function finishInbox(task, reason, at) {
  task.inboxArchive = { reason, at };
  task.inInbox = false;
  task.runStage = null;
  task.updatedAt = at;
  if (sourceClosed(task)) {
    task.status = 'archived';
    task.archivedAt = at;
    task.archiveReason = task.source === 'azure' ? 'Azure 状态：' + task.azureState
      : task.externalState === 'terminated' ? '钉钉原单已撤销'
      : task.externalState === 'reassigned' ? '钉钉原单已离开我的审批节点' : '钉钉原单已办结';
  } else {
    task.status = task.source === 'azure' ? 'not_started' : 'pending_analysis';
    task.archivedAt = null;
    task.archiveReason = null;
  }
}

export function resumeInbox(task) {
  task.inInbox = true;
  if (task.inboxArchive || task.status === 'not_started') {
    task.status = task.pr ? 'pending_review' : task.analysisReady ? 'plan_ready' : 'pending_analysis';
  }
  delete task.inboxArchive;
}

export function migrateInboxArchive(task) {
  if (task.status !== 'archived' || task.inboxArchive || !legacyReasons.has(task.archiveReason)
      || !['azure','dingtalk'].includes(task.source)) return false;
  if (task.source === 'azure' && /^(done|closed|completed|removed|完成|已完成)$/i.test(task.azureState?.trim())) {
    task.azureCompleted = true;
  }
  const at = task.archivedAt || task.updatedAt || new Date().toISOString();
  finishInbox(task, task.archiveReason, at);
  // Old releases cleared OA status on finish. Wait for a successful read before
  // putting an old approval back in the active list, even outside the lookback.
  if (task.source === 'dingtalk' && task.externalId && !sourceClosed(task)) task.verifyOA = true;
  return true;
}
