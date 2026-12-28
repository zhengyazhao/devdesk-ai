// 纯净初始状态：不再内置任何演练/模拟工单或沙箱仓库
export function ensureSandboxRepo() {
  // 已停用自动创建沙箱演练仓
}

export function createSeedState() {
  return {
    nextSeq: 1000,
    sprint: null,
    tasks: [],
    logs: [],
  };
}
