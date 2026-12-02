/**
 * 破坏性测试的数据护栏（2026-12-01）。
 *
 * 背景：`test/werun-board.test.ts` / `test/werun-sync.test.ts` 里有 `WerunDayModel.deleteMany({})`，
 * 它们的前提是「全库只有 fixture 用户有步数」。跑在独占测试库上没问题，
 * 但**单跑时如果直连 dev 库**，就会把手工导入的 3513 天步数清空——
 * 2026-11-30 实际发生过一次（我自己单跑 werun-board 时踩的）。
 *
 * 为什么护栏写在测试里而不是 test/run.sh：
 * 单跑（`node --import tsx --test test/xxx.test.ts`）、IDE 里点运行、CI 换脚本，
 * 都会绕过 run.sh。只有把检查放在**清表之前**才真的拦住。
 *
 * 判据：库名必须落在隔离库（-itest / -test）。dev / 生产库一律拒绝执行。
 */
import { config } from '../../src/config/index.js';

/** 允许执行破坏性清理的库名前缀（库名尾部匹配） */
const ISOLATED_DB = /\/(sport-track-(itest|test))(\?|$)/;

/**
 * 在 `deleteMany({})` 之类的全表清理之前调用。
 * 不满足隔离库条件时直接抛错——**不执行任何删除**，让测试失败而不是悄悄清库。
 *
 * @param what 测试文件名/用例名，用于报错信息
 */
export function assertIsolatedDb(what: string): void {
  const uri = config.mongodbUri || '';
  const m = uri.match(ISOLATED_DB);
  if (m) return;
  const dbName = uri.replace(/^.*\//, '').replace(/\?.*$/, '') || '(未知)';
  throw new Error(
    [
      '',
      '⛔ 数据保护：拒绝执行会清空全表的测试',
      `   测试文件：${what}`,
      `   当前库：${dbName}`,
      '',
      '   这类测试里有 WerunDayModel.deleteMany({})，只能跑在隔离测试库上。',
      '   正确用法：npm test          （走 test/run.sh，自动连 sport-track-itest）',
      '             bash test/run.sh --test-name-pattern="WB1"',
      '',
      '   单跑示例（手动指定隔离库）：',
      '     MONGODB_URI=...sport-track-itest... node --import tsx --test test/werun-board.test.ts',
      '',
    ].join('\n'),
  );
}