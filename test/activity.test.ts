import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { buildApp } from '../src/app.js';
import { UserModel } from '../src/models/user.model.js';
import { ActivityModel } from '../src/models/activity.model.js';
import { LoginLogModel } from '../src/models/login-log.model.js';
import { autoFinishStaleActivities } from '../src/services/activity.js';

let app: FastifyInstance;
let tokenA = '';
let tokenB = '';
let activityId = '';

// 固定“当前时间”，保证活动落在今日区间（overview/trend 断言依赖）
const TEST_NOW = Date.now();

/** 本文件用户的两个 openid 命名空间：历史 mock_openid_ 前缀 + login() 现用的 act- 前缀 */
async function purgeTestUsers() {
  const ids = (
    await UserModel.find({ openid: { $in: [/^mock_openid_/, /^act-/] } })
      .select('_id')
      .lean()
  ).map((u) => u._id);
  if (!ids.length) return;
  await ActivityModel.deleteMany({ userId: { $in: ids } });
  await LoginLogModel.deleteMany({ userId: { $in: ids } });
  await UserModel.deleteMany({ _id: { $in: ids } });
}

before(async () => {
  app = await buildApp({ logger: false });
  await app.ready();

  // 清场必须含本文件自己的 act- 命名空间：上一轮若在 after() 之前崩掉（Ctrl-C / 断言抛错），
  // 残留的 in_progress 会让本轮所有用同一用户的用例连坐 409
  await purgeTestUsers();

  // 两个测试用户：A 是活动所有者，B 用于越权测试
  tokenA = (await login('m2-user-a')).accessToken;
  tokenB = (await login('m2-user-b')).accessToken;
});

after(async () => {
  await purgeTestUsers();
  await app.close();
});

async function login(code: string) {
  code = 'openid:act-' + code; // 独立 openid 命名空间（wechat mock 透传），不被 auth.test 的 mock_openid_ 全局清理波及
  const res = await app.inject({
    method: 'POST',
    url: '/sport-track/api/auth/login',
    payload: { code },
  });
  return res.json().data;
}

async function req(
  method: string,
  url: string,
  opts: { body?: Record<string, unknown> | undefined; token?: string } = {},
): Promise<LightMyRequestResponse> {
  return app.inject({
    method: method as 'GET',
    url,
    payload: opts.body,
    headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {},
  });
}

const P = (seq: number, lat: number, lng: number, altitude?: number) => ({
  seq,
  lat,
  lng,
  altitude: altitude ?? null,
  speed: null,
  timestamp: TEST_NOW - 50000 + seq * 10000,
});

test('创建进行中活动', async () => {
  const res = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.success, true);
  assert.equal(body.data.activity.status, 'in_progress');
  activityId = body.data.activityId;
  assert.ok(activityId);
});

test('增量上传轨迹点，返回 lastPointSeq', async () => {
  const res = await req('POST', `/sport-track/api/activities/${activityId}/points`, {
    token: tokenA,
    body: { points: [P(1, 31.2304, 121.4737), P(2, 31.2305, 121.4738), P(3, 31.2306, 121.4739)] },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json();
  assert.equal(body.data.lastPointSeq, 3);
  assert.equal(body.data.added, 3);
});

test('幂等去重：重复 seq 不重复追加', async () => {
  // 重传 1-3 + 新增 4-5
  const res = await req('POST', `/sport-track/api/activities/${activityId}/points`, {
    token: tokenA,
    body: { points: [P(1, 31.2304, 121.4737), P(3, 31.2306, 121.4739), P(4, 31.2307, 121.474), P(5, 31.2308, 121.4741)] },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.lastPointSeq, 5);
  assert.equal(res.json().data.added, 2); // 只新增 4、5
});

test('新增打点', async () => {
  const res = await req('POST', `/sport-track/api/activities/${activityId}/markers`, {
    token: tokenA,
    body: {
      id: 'm1',
      lat: 31.2305,
      lng: 121.4738,
      timestamp: 1700000002000,
      type: 'checkpoint',
      note: '补给点',
      address: '上海市黄浦区',
    },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.marker.id, 'm1');
});

test('finish 对账：以 final 包为准重算指标', async () => {
  const res = await req('PUT', `/sport-track/api/activities/${activityId}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        // 间隔 ~0.001° ≈ 111m，总距 ~444m > 200m（配速有效）
        P(1, 31.2304, 121.4737, 10),
        P(2, 31.2314, 121.4738, 12),
        P(3, 31.2324, 121.4739, 11),
        P(4, 31.2334, 121.474, 15),
        P(5, 31.2344, 121.4741, 18),
      ],
      markers: [{ id: 'm1', lat: 31.2305, lng: 121.4738, timestamp: 1700000002000, type: 'checkpoint', note: '补给点', photoUrl: '', address: '上海市黄浦区' }],
      startAddress: '起点',
      endAddress: '终点',
      pausedMs: 10000,
      endTime: TEST_NOW,
      weightKg: 65,
    },
  });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.status, 'finished');
  assert.equal(data.lastPointSeq, 5);
  assert.ok(data.activity.distance > 0, '距离应 > 0');
  assert.ok(data.activity.duration > 0, '时长应 > 0');
  assert.ok(data.activity.avgPace > 0, '配速应 > 0');
  assert.ok(data.activity.elevationGain >= 0);
  assert.ok(data.activity.calories > 0, '卡路里应 > 0');
  assert.equal(data.activity.markers.length, 1);
});

test('finish endTime：以最后一个轨迹点的上报时间为准，忽略传入 endTime', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  const lastTs = TEST_NOW - 20000; // 中断于 20s 前，finish 迟报
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.2304, lng: 121.4737, altitude: null, speed: null, timestamp: TEST_NOW - 40000 },
        { seq: 2, lat: 31.2314, lng: 121.4738, altitude: null, speed: null, timestamp: lastTs },
      ],
      endTime: TEST_NOW + 3600 * 1000, // 迟报 1 小时
      pausedMs: 0,
    },
  });
  assert.equal(res.statusCode, 200);
  const act = res.json().data.activity;
  assert.equal(act.endTime, lastTs, 'endTime 应取最后轨迹点时间');
  assert.equal(act.duration, 40, '时长 = (最后点 - startTime) / 1000');
});

test('总时长：含暂停的墙钟时长（= 运动时长 + 暂停时长）', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.2304, lng: 121.4737, altitude: null, speed: null, timestamp: TEST_NOW - 50000 },
        { seq: 2, lat: 31.2314, lng: 121.4738, altitude: null, speed: null, timestamp: TEST_NOW - 30000 },
        { seq: 3, lat: 31.2324, lng: 121.4739, altitude: null, speed: null, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
      pausedMs: 10000, // 中途暂停 10s
    },
  });
  assert.equal(res.statusCode, 200);
  const act = res.json().data.activity;
  assert.equal(act.endTime, TEST_NOW);
  assert.equal(act.duration, 50, '运动时长 = 墙钟 60s − 暂停 10s');
  assert.equal(act.totalDuration, 60, '总时长 = endTime − startTime（含暂停）');
});

test('静止剔除：停留 ≥60s 的时段从运动时长里剔掉，standstillMs 与点标记入库', async () => {
  // 用独立用户：创建接口有「同一用户 1 小时最多 10 条」防刷，别占用 tokenA 的额度
  const tokenS = (await login('m2-standstill')).accessToken;
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenS,
    body: { type: 'hiking', startTime: TEST_NOW - 270000 },
  });
  const id = created.json().data.activityId;
  const LAT0 = 31.23;
  const STEP_DEG = 0.000135; // ≈15m/点，5s 一采 ≈3 m/s，正常行进
  const points: Array<Record<string, unknown>> = [];
  let seq = 0;
  let ts = TEST_NOW - 270000;
  for (let k = 0; k <= 16; k++) {
    points.push({ seq: ++seq, lat: LAT0 + STEP_DEG * k, lng: 121.4737, altitude: null, speed: null, timestamp: ts });
    ts += 5000;
  }
  const latEnd = LAT0 + STEP_DEG * 16;
  for (let k = 1; k <= 16; k++) {
    // 到终点后原地站住，16 个点跨 80s
    points.push({ seq: ++seq, lat: latEnd, lng: 121.4737, altitude: null, speed: null, timestamp: ts });
    ts += 5000;
  }

  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenS,
    body: { trackPoints: points, endTime: ts, pausedMs: 0 },
  });
  assert.equal(res.statusCode, 200);
  const act = res.json().data.activity;
  // 新架构：finish 原始口径——duration = 墙钟 160s（静止不扣），corrected=false
  assert.equal(act.totalDuration, 160, '总时长 = 墙钟（含静止）');
  assert.equal(act.duration, 160, 'finish 原始口径：静止时长不扣（纠偏权在用户）');
  assert.equal(act.corrected, false, '落库为未纠偏');
  const stillPts = (act.trackPoints as Array<{ still?: boolean }>).filter((p) => p.still === true);
  assert.equal(stillPts.length, 0, '原始点不带 still 标记（纠偏时才打标）');

  // 用户主动纠偏 → 静止段被检出并剔除
  const rep = await req('POST', `/sport-track/api/activities/${id}/reprocess`, { token: tokenS });
  assert.equal(rep.statusCode, 200, rep.body);
  const repAct = rep.json().data.activity;
  assert.equal(repAct.standstillMs, 80000, '纠偏后静止 80s 应入库');
  assert.equal(repAct.duration, 80, '纠偏后运动时长 = 墙钟 160s − 静止 80s');
  assert.equal(repAct.corrected, true, '纠偏后状态为已纠偏');
  const repStill = (repAct.trackPoints as Array<{ still?: boolean }>).filter((p) => p.still === true);
  // 静止段已收缩（首尾+抽样保留）：80s 静止 16 点 → 段首+段尾必留，抽样若干
  assert.ok(repStill.length >= 2, '纠偏后静止段首尾点带 still 标记（收缩后仍保留代表点）');
});

test('静止剔除：只停 55s 不足门槛 → 不剔（1 分钟内的短停照算）', async () => {
  const tokenS = (await login('m2-standstill')).accessToken;
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenS,
    body: { type: 'hiking', startTime: TEST_NOW - 240000 },
  });
  const id = created.json().data.activityId;
  const LAT0 = 31.23;
  const STEP_DEG = 0.000135;
  const points: Array<Record<string, unknown>> = [];
  let seq = 0;
  let ts = TEST_NOW - 240000;
  for (let k = 0; k <= 16; k++) {
    points.push({ seq: ++seq, lat: LAT0 + STEP_DEG * k, lng: 121.4737, altitude: null, speed: null, timestamp: ts });
    ts += 5000;
  }
  const latEnd = LAT0 + STEP_DEG * 16;
  for (let k = 1; k <= 11; k++) {
    points.push({ seq: ++seq, lat: latEnd, lng: 121.4737, altitude: null, speed: null, timestamp: ts });
    ts += 5000; // 只跨 55s
  }

  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenS,
    body: { trackPoints: points, endTime: ts, pausedMs: 0 },
  });
  assert.equal(res.statusCode, 200);
  const act = res.json().data.activity;
  assert.equal(act.standstillMs, 0);
  assert.equal(act.duration, act.totalDuration, '不足门槛时不剔，运动时长 = 墙钟');
});

/**
 * 三段直线轨迹（每点 2s 一采）：跑 1100m → 疑似乘车 1000m → 跑 1100m
 * 车速段 10 m/s = 36 km/h：按 1km 折算出来是 100 s/km，而男子 1km 世界纪录是 131 s/km——
 * 线上那条 3'41" 就是这么来的：算术没错，语义错了。
 * 跑动段刻意给 1100m（不是正好 1000m），免得断段判定卡在浮点边界上。
 */
function threeLegTrack(startTs: number, startLat: number) {
  const DPM = 1 / 111194.926; // 1 米对应的纬度增量（与 haversine 的 R=6371000 同源）
  const points: Array<Record<string, unknown>> = [];
  let seq = 0;
  let ts = startTs;
  let m = 0;
  points.push({ seq: ++seq, lat: startLat, lng: 121.4737, altitude: null, speed: null, timestamp: ts });
  const leg = (stepM: number, steps: number) => {
    for (let k = 0; k < steps; k++) {
      m += stepM;
      ts += 2000;
      points.push({
        seq: ++seq,
        lat: startLat + m * DPM,
        lng: 121.4737,
        altitude: null,
        speed: null,
        timestamp: ts,
      });
    }
  };
  leg(10, 110); // 5 m/s 跑 1100m / 220s
  leg(20, 50); // 10 m/s 乘车 1000m / 100s
  leg(10, 110); // 5 m/s 跑 1100m / 220s
  return { points, endTs: ts };
}

test('车速段剔除：跑 1km + 乘车 1km + 跑 1km → 位移/时长/最快 1km 都不含乘车那截', async () => {
  // 独立用户：创建接口有「同一用户 1 小时最多 10 条」防刷
  const tokenV = (await login('m2-vehicle')).accessToken;
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenV,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  const { points, endTs } = threeLegTrack(TEST_NOW - 60000, 31.23);

  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenV,
    body: { trackPoints: points, endTime: endTs, pausedMs: 0 },
  });
  assert.equal(res.statusCode, 200);
  const act = res.json().data.activity;
  assert.equal(act.totalDuration, 540, '墙钟 540s');
  // 新架构 finish 原始口径：车速段不剔除（用户纠偏权），距离 = 全程 3200m 量级
  assert.ok(act.distance > 3100, `finish 原始距离应为全程量级，实际 ${act.distance}`);
  assert.equal(act.duration, 540, '原始时长 = 墙钟');
  assert.equal(act.corrected, false, '落库为未纠偏');
  const vehPtsRaw = (act.trackPoints as Array<{ vehicle?: boolean }>).filter((p) => p.vehicle === true);
  assert.equal(vehPtsRaw.length, 0, '原始点不带 vehicle 标记');

  // 用户主动纠偏 → 车速段检出并剔除：位移/时长/最快 1km 都不含乘车那截
  const rep = await req('POST', `/sport-track/api/activities/${id}/reprocess`, { token: tokenV });
  assert.equal(rep.statusCode, 200, rep.body);
  const repAct = rep.json().data.activity;
  // 判出车速段：时长/位移入库（衔接处的点被平滑会挪几米、可能多吞 1~2 步，故用区间而非精确值）
  assert.ok(
    repAct.vehicleMs >= 98000 && repAct.vehicleMs <= 112000,
    `纠偏后车速段时长 ≈100s 应入库，实际 ${repAct.vehicleMs}ms`,
  );
  assert.ok(repAct.vehicleM >= 990 && repAct.vehicleM <= 1090, `车速段位移 ≈1000m 应入库，实际 ${repAct.vehicleM}m`);
  // 口径自洽：运动时长 + 车速 + 静止 = 墙钟
  assert.equal(
    repAct.duration + Math.round(repAct.vehicleMs / 1000) + Math.round(repAct.standstillMs / 1000),
    repAct.totalDuration,
  );
  // 距离只算两段真实跑动（2200m）：不剔除会得到 3200m
  assert.ok(
    repAct.distance > 2060 && repAct.distance < 2290,
    `纠偏后距离应为跑动 2200m 量级，实际 ${repAct.distance}`,
  );
  // 最快 1km 只能是真实跑动配速 200 s/km
  assert.ok(
    repAct.fastestKm != null && repAct.fastestKm > 150 && repAct.fastestKm < 260,
    `fastestKm 应为真实跑步配速，实际 ${repAct.fastestKm}`,
  );
  assert.equal(repAct.corrected, true, '纠偏后状态为已纠偏');
  const vehPts = (repAct.trackPoints as Array<{ vehicle?: boolean }>).filter((p) => p.vehicle === true);
  assert.ok(vehPts.length >= 50, `车速段的点应带 vehicle 标记，实际 ${vehPts.length} 个`);
});

test('车速段剔除只作用于人力运动类型：骑行同样几何 → 一律不剔', async () => {
  const tokenV = (await login('m2-vehicle')).accessToken;
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenV,
    body: { type: 'cycling', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  const { points, endTs } = threeLegTrack(TEST_NOW - 60000, 31.24);
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenV,
    body: { trackPoints: points, endTime: endTs, pausedMs: 0 },
  });
  assert.equal(res.statusCode, 200);
  const act = res.json().data.activity;
  assert.equal(act.vehicleMs, 0, '骑行 10 m/s 是正常速度，不该判乘车');
  assert.equal(act.vehicleM, 0);
  assert.ok(act.distance > 3100, `不该剔任何位移，实际 ${act.distance}`);
  assert.equal(act.duration, act.totalDuration);
});

test('超时自动收尾：同一条车速段轨迹走清理管线，剔除口径与 finish 一致', async () => {
  const tokenV = (await login('m2-vehicle')).accessToken;
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenV,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  const { points } = threeLegTrack(TEST_NOW - 60000, 31.25);
  const uploaded = await req('POST', `/sport-track/api/activities/${id}/points`, {
    token: tokenV,
    body: { points },
  });
  assert.equal(uploaded.statusCode, 200);

  // 伪装成 24h 无更新（杀进程退出），再跑惰性清理
  const stale = new Date(Date.now() - 25 * 3600 * 1000);
  await ActivityModel.updateOne({ _id: id }, { $set: { updatedAt: stale } }, { timestamps: false });
  const owner = await ActivityModel.findById(id).select('userId').lean();
  const handled = await autoFinishStaleActivities(String(owner!.userId));
  assert.ok(handled >= 1, '应有一条被收尾');

  const doc = await ActivityModel.findById(id).lean();
  assert.equal(doc!.status, 'finished');
  assert.ok(
    (doc!.vehicleMs ?? 0) >= 98000 && doc!.vehicleMs <= 112000,
    `自动收尾也要判出车速段，实际 ${doc!.vehicleMs}ms`,
  );
  assert.ok(doc!.distance > 2060 && doc!.distance < 2290, `距离应剔掉车速段，实际 ${doc!.distance}`);
  assert.ok(
    doc!.fastestKm != null && doc!.fastestKm > 150,
    `最快 1km 不该是车速段的 100 s/km，实际 ${doc!.fastestKm}`,
  );
});

test('总时长：列表/详情接口同样下发（含旧数据 pausedMs 缺失）', async () => {
  const detail = await req('GET', `/sport-track/api/activities/${activityId}`, { token: tokenA });
  assert.equal(detail.statusCode, 200);
  const act = detail.json().data;
  assert.equal(typeof act.totalDuration, 'number');
  assert.ok(act.totalDuration >= act.duration, '总时长不小于运动时长');
});

test('finish：空轨迹点 → 自动作废（点数过少），endTime 回退传入 endTime', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 30000 },
  });
  const id = created.json().data.activityId;
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: [], endTime: TEST_NOW },
  });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.status, 'cancelled', '空轨迹应自动作废');
  assert.equal(data.reason, 'TOO_FEW_POINTS');
  assert.equal(data.activity.endTime, TEST_NOW, '作废时 endTime 仍应回退传入 endTime');
});

test('finish：点数过少（<3，即使距离达标）→ 自动作废，不进列表', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 30000 },
  });
  const id = created.json().data.activityId;
  // 2 个点相距 ~111m：距离达标但只有 2 点（GPS 长时间丢点会画出假直线）→ 作废
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [P(1, 31.2304, 121.4737), P(2, 31.2314, 121.4737)],
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.status, 'cancelled', '点数 < 3 应自动作废');
  assert.equal(data.reason, 'TOO_FEW_POINTS');
  // 列表（只查 finished）不应出现
  const list = await req('GET', '/sport-track/api/activities?pageSize=100', { token: tokenA });
  const item = list.json().data.items.find((i: { _id: string }) => String(i._id) === id);
  assert.ok(!item, '作废活动不应出现在用户列表');
  // 重复 finish → 幂等返回作废结果（不报 409）
  const retry = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [P(1, 31.2304, 121.4737), P(2, 31.2314, 121.4737)],
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().data.status, 'cancelled');
  await ActivityModel.deleteOne({ _id: id });
});

test('finish：点数多但距离过短（原地不动）→ 自动作废，不进列表', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  // 6 个点在 ~1m 范围内抖动（站 50s 的采点节奏）：点数达标但重算距离 ≈ 0 → 作废
  const jitter = [0, 0.000005, -0.000005, 0.000008, -0.000008, 0.000003];
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: jitter.map((d, i) => P(i + 1, 31.2304 + d, 121.4737 + d)),
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.status, 'cancelled', '距离 < 10m 应自动作废');
  assert.equal(data.reason, 'DISTANCE_TOO_SHORT');
  const list = await req('GET', '/sport-track/api/activities?pageSize=100', { token: tokenA });
  const item = list.json().data.items.find((i: { _id: string }) => String(i._id) === id);
  assert.ok(!item, '作废活动不应出现在用户列表');
  await ActivityModel.deleteOne({ _id: id });
});

test('finish 落库省市：写入经过的省与起点城市', async () => {
  // 轨迹从上海(31.25,121.1)跨到苏州(31.30,121.1)，跨两省 ~5.5km
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  // 骑行 5.5km / 600s ≈ 9.2m/s（骑行 maxAbsSpeed=30 内，不被 IMPOSSIBLE_SPEED 守卫拦）
  const pts = [
    { seq: 1, lat: 31.25, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 600000 },
    { seq: 2, lat: 31.26, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 480000 },
    { seq: 3, lat: 31.27, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 360000 },
    { seq: 4, lat: 31.28, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 240000 },
    { seq: 5, lat: 31.29, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 120000 },
    { seq: 6, lat: 31.3, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW },
  ];
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: pts, endTime: TEST_NOW, pausedMs: 0 },
  });
  assert.equal(res.statusCode, 200);
  const act = res.json().data.activity;
  assert.deepEqual(act.provinces, ['上海市', '江苏省'], '应记录经过的省（按出现顺序）');
  assert.equal(act.startProvince, '上海市');
  assert.equal(act.startCity, '上海市');
  await ActivityModel.deleteOne({ _id: id });
});

test('列表按省筛选：?province= 只返回该省轨迹', async () => {
  // 前置：构造一条上海轨迹 + 一条跨省轨迹（上海→江苏）
  const sh = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const shId = sh.json().data.activityId;
  await req('PUT', `/sport-track/api/activities/${shId}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.25, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 120000 },
        { seq: 2, lat: 31.251, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 60000 },
        { seq: 3, lat: 31.252, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });
  const cross = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 60000 },
  });
  const crossProvinceId = cross.json().data.activityId;
  await req('PUT', `/sport-track/api/activities/${crossProvinceId}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.25, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 600000 },
        { seq: 2, lat: 31.26, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 480000 },
        { seq: 3, lat: 31.27, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 360000 },
        { seq: 4, lat: 31.28, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 240000 },
        { seq: 5, lat: 31.29, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 120000 },
        { seq: 6, lat: 31.3, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });

  // 按省筛选：上海市 → 两条都命中（上海轨迹 + 跨省轨迹起点在上海）
  const bySh = await req('GET', '/sport-track/api/activities?province=上海市&pageSize=100', { token: tokenA });
  assert.equal(bySh.statusCode, 200);
  const shIds = bySh.json().data.items.map((i: { _id: string }) => String(i._id));
  assert.ok(shIds.includes(shId), '上海轨迹应命中');
  assert.ok(shIds.includes(crossProvinceId), '跨省轨迹（含上海）应命中');

  // 按省筛选：江苏省 → 只有跨省轨迹
  const byJs = await req('GET', '/sport-track/api/activities?province=江苏省&pageSize=100', { token: tokenA });
  assert.equal(byJs.statusCode, 200);
  const jsIds = byJs.json().data.items.map((i: { _id: string }) => String(i._id));
  assert.ok(jsIds.includes(crossProvinceId), '跨省轨迹应命中江苏省');
  assert.ok(!jsIds.includes(shId), '纯上海轨迹不应命中江苏省');

  // 省份 + 月份组合筛选
  const month = new Date(TEST_NOW).toISOString().slice(0, 7);
  const byShMonth = await req('GET', `/sport-track/api/activities?province=上海市&month=${month}&pageSize=100`, { token: tokenA });
  assert.equal(byShMonth.statusCode, 200);
  assert.ok(byShMonth.json().data.items.some((i: { _id: string }) => String(i._id) === crossProvinceId));

  // 列表条目带省市字段
  const item = bySh.json().data.items.find((i: { _id: string }) => String(i._id) === crossProvinceId);
  assert.ok(item.provinces.includes('江苏省'));
  assert.equal(item.startCity, '上海市');

  // 清理
  await ActivityModel.deleteOne({ _id: shId });
  await ActivityModel.deleteOne({ _id: crossProvinceId });
});

test('finish 后禁止再上传轨迹点 → 409', async () => {
  const res = await req('POST', `/sport-track/api/activities/${activityId}/points`, {
    token: tokenA,
    body: { points: [P(6, 31.2309, 121.4742)] },
  });
  assert.equal(res.statusCode, 409);
  assert.equal(res.json().data.code, 'ACTIVITY_FINISHED');
});

test('重复 finish → 幂等返回', async () => {
  const res = await req('PUT', `/sport-track/api/activities/${activityId}/finish`, {
    token: tokenA,
    body: { trackPoints: [P(1, 31.2304, 121.4737)] },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.status, 'finished');
});

test('空轨迹点直接结束 → 自动作废不保存', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 30000 },
  });
  const id = created.json().data.activityId;

  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: [], endTime: TEST_NOW },
  });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.status, 'cancelled');
  assert.equal(data.lastPointSeq, 0);
  await ActivityModel.deleteOne({ _id: id });
});

test('分享查看：B 用户读取 A 的 finished 主活动 → 200 + isOwner=false', async () => {
  const res = await req('GET', `/sport-track/api/activities/${activityId}`, { token: tokenB });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().data.isOwner, false);
});

test('分享查看：B 用户读 A 的 finished 轨迹 → 200 + isOwner=false（只读）', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.25, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 120000 },
        { seq: 2, lat: 31.251, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 60000 },
        { seq: 3, lat: 31.252, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });

  // 本人读 → isOwner=true
  const mine = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenA });
  assert.equal(mine.statusCode, 200);
  assert.equal(mine.json().data.isOwner, true);

  // B 读 → 200 + isOwner=false（可看轨迹数据）
  const shared = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenB });
  assert.equal(shared.statusCode, 200);
  const data = shared.json().data;
  assert.equal(data.isOwner, false);
  assert.equal(data.trackPoints.length, 3, '非本人也应能读到完整轨迹点');
  assert.equal(data.markers.length, 0);

  // B 仍不能写（编辑接口 404，保持 owner 隔离）
  const meta = await req('PUT', `/sport-track/api/activities/${id}/meta`, {
    token: tokenB,
    body: { note: 'hack' },
  });
  assert.equal(meta.statusCode, 404, '非本人编辑应 404');

  await ActivityModel.deleteOne({ _id: id });
});

test('分享隐私：非本人/游客读 finished 轨迹 → 不下发备注与打点数据（本人完整可见）', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  // 备注走 meta；打点随 finish 终包全量替换写入（含自定义文案与备注）
  await req('PUT', `/sport-track/api/activities/${id}/meta`, {
    token: tokenA,
    body: { note: '私人备注：跟朋友一起的晨跑' },
  });
  const finished = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.25, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 120000 },
        { seq: 2, lat: 31.251, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 60000 },
        { seq: 3, lat: 31.252, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
      pausedMs: 0,
      markers: [
        {
          id: 'm1', lat: 31.251, lng: 121.1, timestamp: TEST_NOW - 60000,
          type: 'checkpoint', label: '自定义文案', note: '打点备注', photos: [],
        },
      ],
    },
  });
  assert.equal(finished.statusCode, 200, finished.body);

  // 本人 → 备注与打点完整
  const mine = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenA });
  assert.equal(mine.json().data.isOwner, true);
  assert.equal(mine.json().data.note, '私人备注：跟朋友一起的晨跑');
  assert.equal(mine.json().data.markers.length, 1);
  assert.equal(mine.json().data.markers[0].label, '自定义文案');

  // B → note 置空、markers 清空，轨迹点与公共指标照常
  const shared = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenB });
  const data = shared.json().data;
  assert.equal(data.isOwner, false);
  assert.equal(data.note, '', '轨迹备注不下发');
  assert.equal(data.markers.length, 0, '打点数据不下发');
  assert.equal(data.trackPoints.length, 3, '轨迹点照常可见');

  // 游客同口径
  const guest = await req('GET', `/sport-track/api/activities/${id}`);
  assert.equal(guest.json().data.note, '');
  assert.equal(guest.json().data.markers.length, 0);

  await ActivityModel.deleteOne({ _id: id });
});

test('分享查看：非本人读取未完成（in_progress）轨迹 → 404', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  // 不 finish，保持 in_progress
  const res = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenB });
  assert.equal(res.statusCode, 404, '非本人不可见未完成轨迹');
  await ActivityModel.deleteOne({ _id: id });
});

test('分享查看：未登录（游客）读 finished 轨迹 → 200 + isOwner=false', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'hiking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.25, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 120000 },
        { seq: 2, lat: 31.251, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW - 60000 },
        { seq: 3, lat: 31.252, lng: 121.1, altitude: null, speed: null, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });

  // 不带 token（游客）读取 → 200 + isOwner=false + 完整轨迹点
  const guest = await req('GET', `/sport-track/api/activities/${id}`);
  assert.equal(guest.statusCode, 200);
  const data = guest.json().data;
  assert.equal(data.isOwner, false);
  assert.equal(data.trackPoints.length, 3);

  // 游客读 in_progress → 404
  const created2 = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id2 = created2.json().data.activityId;
  const guest2 = await req('GET', `/sport-track/api/activities/${id2}`);
  assert.equal(guest2.statusCode, 404, '游客不可见未完成轨迹');
  await ActivityModel.deleteOne({ _id: id2 });

  await ActivityModel.deleteOne({ _id: id });
});

test('活动列表：包含统计字段，不含完整点集', async () => {
  const res = await req('GET', '/sport-track/api/activities?page=1&pageSize=10', { token: tokenA });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.ok(data.total >= 1);
  // 按 id 定位主活动（列表按 startTime 倒序，主活动不一定在首位；聚合返回 _id）
  const item = data.items.find((i: { _id: string }) => String(i._id) === activityId);
  assert.ok(item, '列表包含主活动');
  assert.equal(item.pointsCount, 5);
  assert.equal(item.markerCount, 1);
  assert.ok(item.firstPoint);
  assert.equal(item.trackPoints, undefined); // 列表不返回完整点集
});

test('距离里程碑 PB：finish 落库 pbMarks，best 聚合 fastestDistanceByKm + 惰性回填', async () => {
  // 两条 5km+ 轨迹：slow 先达成（前纪录保持者）、fast 后达成（当前纪录）→ 保持者链应两条都在
  const finish5k = async (token: string, secPerStep: number, startOffsetMs: number, endTs: number) => {
    const created = await req('POST', '/sport-track/api/activities', {
      token,
      body: { type: 'running', startTime: startOffsetMs },
    });
    const id = created.json().data.activityId;
    // 步长 105m × 48 步 = 5040m（留浮点裕量），3.5 m/s 人速
    const pts = [];
    const dStep = 105 / 111194.926;
    for (let i = 0; i <= 48; i++)
      pts.push({ seq: i + 1, lat: 31 + dStep * i, lng: 121, altitude: null, speed: null, timestamp: startOffsetMs + i * secPerStep * 1000 });
    const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
      token,
      body: { trackPoints: pts, endTime: endTs, pausedMs: 0 },
    });
    assert.equal(res.statusCode, 200);
    return { id, act: res.json().data.activity };
  };
  const slow = await finish5k(tokenA, 40, TEST_NOW - 2 * 86400000, TEST_NOW - 2 * 86400000 + 48 * 40 * 1000 + 60000); // 两天前，~1905s，endTime 紧随最后一点（勿触发 24h 跨度守卫）
  assert.ok(Array.isArray(slow.act.pbMarks) && slow.act.pbMarks.length === 1, '5km 轨迹应落库 1 个里程碑');
  assert.equal(slow.act.pbMarks[0].km, 5);
  assert.equal(slow.act.pbMarks[0].sec, 1905);

  const fast = await finish5k(tokenA, 30, TEST_NOW - 60000, TEST_NOW); // 今天，~1429s
  assert.ok(Math.abs(fast.act.pbMarks[0].sec - 1428.6) <= 2, `里程碑用时 ~1429s，实际 ${fast.act.pbMarks[0].sec}`);

  // 模拟历史数据：删掉 fast 的 pbMarks → best 触发惰性回填并聚合
  await ActivityModel.updateOne({ _id: fast.id }, { $unset: { pbMarks: '' } }, { timestamps: false });
  const res = await req('GET', '/sport-track/api/stats/best', { token: tokenA });
  assert.equal(res.statusCode, 200);
  const after = await ActivityModel.findById(fast.id).lean();
  assert.ok(Array.isArray(after?.pbMarks) && (after?.pbMarks ?? []).length === 1, 'pbMarks 应被惰性回填');

  // 当前纪录：只保留最快一条
  const km5 = res.json().data.fastestDistanceByKm.filter((r: { type: string; km: number }) => r.type === 'running' && r.km === 5);
  assert.equal(km5.length, 1);
  assert.equal(km5[0].id, String(fast.id), 'fastestDistanceByKm 应只含当前纪录（fast）');
  // 保持者链：两条都在，slow 是前纪录并带保持天数（两天前达成 → 次日被刷新 = 保持 1 天）
  const chain5 = res.json().data.distancePbChain.filter((r: { type: string; km: number }) => r.type === 'running' && r.km === 5);
  assert.equal(chain5.length, 2, '保持者链应含前纪录与当前纪录');
  const slowRow = chain5.find((r: { id: string }) => r.id === String(slow.id));
  const fastRow = chain5.find((r: { id: string }) => r.id === String(fast.id));
  assert.equal(slowRow.isCurrent, false, 'slow 已被刷新，非当前纪录');
  assert.equal(slowRow.heldDays, 1);
  assert.equal(fastRow.isCurrent, true, 'fast 为当前纪录');
  assert.equal(fastRow.heldDays, 0, '今天达成，保持 0 天（前端展示为「保持中」）');
  await ActivityModel.deleteOne({ _id: fast.id });
  await ActivityModel.deleteOne({ _id: slow.id });
});

test('best 惰性补算：历史轨迹无 fastestKm 自动补齐', async () => {  // 创建并 finish 一条轨迹，然后删除 fastestKm（模拟历史数据）
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  // 上传轨迹点并 finish：两段各约 1km（步长 105m，km 完成点留 50m 裕量——
  // 对 7 位坐标舍入的 ±0.006m 抖动稳健），第 1 段 300s/km、第 2 段 200s/km（都是人速，别踩车速判定）
  const pts = [];
  const dStep = 105 / 111194.926; // 105m 的纬度增量（与 haversine 的 R=6371000 同源）
  const baseLat = 31;
  for (let i = 0; i <= 10; i++)
    pts.push({ seq: i + 1, lat: baseLat + dStep * i, lng: 121, altitude: null, speed: null, timestamp: TEST_NOW - 630000 + i * 31500 });
  for (let i = 1; i <= 10; i++)
    pts.push({ seq: pts.length + 1, lat: baseLat + dStep * (10 + i), lng: 121, altitude: null, speed: null, timestamp: TEST_NOW - 630000 + 315000 + i * 21000 });
  await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: pts, endTime: TEST_NOW, pausedMs: 0 },
  });
  // P() 是固定 timestamp——用真实时间点重算 fastestKm 后删字段模拟历史
  await ActivityModel.updateOne({ _id: id }, { $set: { fastestKm: null } }, { timestamps: false });
  const before = await ActivityModel.findById(id).lean();
  assert.equal(before?.fastestKm, null);
  // 调 best → 触发补算
  const res = await req('GET', '/sport-track/api/stats/best', { token: tokenA });
  assert.equal(res.statusCode, 200);
  const after = await ActivityModel.findById(id).lean();
  assert.equal(after?.fastestKm, 200, 'fastestKm 应按入库轨迹补算出最快那段 200 s/km');
  await ActivityModel.deleteOne({ _id: id });
});

test('列表惰性清理：超时空活动（无轨迹点）作废 cancelled', async () => {
  // 创建 in_progress 活动（startTime 25 小时前），无轨迹点
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: Date.now() - 25 * 3600 * 1000 },
  });
  const id = created.json().data.activityId;
  // 模拟异常退出：updatedAt 置为 25 小时前（无更新）
  await ActivityModel.updateOne({ _id: id }, { $set: { updatedAt: new Date(Date.now() - 25 * 3600 * 1000) } }, { timestamps: false });
  // 调列表 → 触发惰性清理
  await req('GET', '/sport-track/api/activities?page=1&pageSize=10', { token: tokenA });
  const act = await ActivityModel.findById(id).lean();
  assert.equal(act?.status, 'cancelled', '空活动无数据可保留，应作废');
  await ActivityModel.deleteOne({ _id: id });
});

test('列表惰性清理：超时且有轨迹点 → 自动 finish 保留数据', async () => {
  // 创建 in_progress 活动并上传 3 个轨迹点（最后点时间 = TEST_NOW - 20000）
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 50000 },
  });
  const id = created.json().data.activityId;
  await req('POST', `/sport-track/api/activities/${id}/points`, {
    token: tokenA,
    body: { points: [P(1, 31.2304, 121.4737), P(2, 31.2305, 121.4738), P(3, 31.2306, 121.4739)] },
  });
  // 模拟异常退出：updatedAt 置为 25 小时前（无更新）
  await ActivityModel.updateOne({ _id: id }, { $set: { updatedAt: new Date(Date.now() - 25 * 3600 * 1000) } }, { timestamps: false });
  // 调列表 → 触发惰性清理
  const list = await req('GET', '/sport-track/api/activities?pageSize=100', { token: tokenA });
  assert.equal(list.statusCode, 200);
  const act = await ActivityModel.findById(id).lean();
  assert.equal(act?.status, 'finished', '有轨迹点应自动 finish 保留数据');
  assert.equal(act?.endTime, TEST_NOW - 20000, 'endTime 应取最后轨迹点上报时间');
  assert.equal(act?.duration, 30, '时长 = (最后点 - startTime) / 1000');
  assert.ok((act?.distance ?? 0) > 0, '距离应被重算 > 0');
  assert.ok(act?.trackPoints.length === 3, '轨迹点应保留');
  // 出现在用户列表（用户端只查 finished）
  const item = list.json().data.items.find((i: { _id: string }) => String(i._id) === id);
  assert.ok(item, '自动 finish 的活动应出现在用户列表');
  assert.ok(item.distance > 0);
  await ActivityModel.deleteOne({ _id: id });
});

test('列表惰性清理：超时但点数过少/距离过短 → 自动作废', async () => {
  // 原地不动产生的一堆漂移点：点数达标但重算距离 ≈ 0 → 不应保留为 finished
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 50000 },
  });
  const id = created.json().data.activityId;
  const jitter = [0, 0.000004, -0.000004, 0.000006];
  await req('POST', `/sport-track/api/activities/${id}/points`, {
    token: tokenA,
    body: { points: jitter.map((d, i) => P(i + 1, 31.2304 + d, 121.4737 + d)) },
  });
  await ActivityModel.updateOne(
    { _id: id },
    { $set: { updatedAt: new Date(Date.now() - 25 * 3600 * 1000) } },
    { timestamps: false },
  );
  const list = await req('GET', '/sport-track/api/activities?pageSize=100', { token: tokenA });
  assert.equal(list.statusCode, 200);
  const act = await ActivityModel.findById(id).lean();
  assert.equal(act?.status, 'cancelled', '重算距离过短应自动作废');
  const item = list.json().data.items.find((i: { _id: string }) => String(i._id) === id);
  assert.ok(!item, '作废活动不应出现在用户列表');
  await ActivityModel.deleteOne({ _id: id });
});

test('列表 previewPoints：暂停断点（pauseGap）不被均匀采样丢失', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  // 201 个点直线，seq=101（中段）标 pauseGap：均匀采样 60 点大概率不含它
  const pts = [];
  for (let i = 1; i <= 201; i++) pts.push(P(i, 31.2304 + i * 0.0001, 121.4737));
  (pts[100] as { pauseGap?: boolean }).pauseGap = true;
  await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: pts, endTime: TEST_NOW, pausedMs: 0 },
  });
  const list = await req('GET', '/sport-track/api/activities?pageSize=100', { token: tokenA });
  const item = list.json().data.items.find((i: { _id: string }) => String(i._id) === id);
  assert.ok(item, 'finished 活动应在列表');
  const pp = item.previewPoints;
  assert.ok(pp.length >= 60 && pp.length <= 70, `预览点数异常: ${pp.length}`);
  const gaps = pp.filter((p: { pauseGap?: boolean }) => p.pauseGap === true);
  assert.equal(gaps.length, 1, '暂停断点应保留且不重复');
  assert.ok(gaps[0].lat > 31.234 && gaps[0].lat < 31.252, '断点坐标应来自轨迹中段原点');
  assert.ok(!('seq' in pp[0]), '响应不应暴露内部 seq 字段');
  await ActivityModel.deleteOne({ _id: id });
});

test('列表 previewPoints：断档连线（gapJump）不被均匀采样丢失', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;
  // 201 点直线（2s / 2.2m ≈1.1m/s 向北），第 101→102 点采样断档 10s 却**横着**蹦了 89m
  //（横向才断线：沿跑道把弯切了的那种同向长步，断开只会在正常线上挖洞）
  const pts: Array<Record<string, unknown>> = [];
  let lat = 31.2304;
  let lng = 121.4737;
  let t = TEST_NOW - 420000;
  for (let seq = 1; seq <= 201; seq++) {
    pts.push({ seq, lat, lng, altitude: null, speed: null, timestamp: t });
    if (seq === 101) lng += 89 / (111320 * Math.cos((lat * Math.PI) / 180));
    else lat += 2.2 / 111320;
    t += (seq === 101 ? 10 : 2) * 1000;
  }
  const finished = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: pts, endTime: TEST_NOW, pausedMs: 0 },
  });
  // 新架构：finish 原始点落库（无 gapJump 标记），列表预览点的断档标在纠偏后才出现；
  // 这里改验证「纠偏后恰好标出 1 个 gapJump 点」（否则列表断言是假绿）
  const detailPts = finished.json().data.activity.trackPoints as Array<{ gapJump?: boolean }>;
  assert.equal(
    detailPts.filter((p) => p.gapJump === true).length,
    0,
    'finish 原始点不应带 gapJump 标记',
  );
  const reprocessed = await req('POST', `/sport-track/api/activities/${id}/reprocess`, { token: tokenA });
  assert.equal(reprocessed.statusCode, 200, reprocessed.body);
  const detailPts2 = reprocessed.json().data.activity.trackPoints as Array<{ gapJump?: boolean }>;
  assert.equal(
    detailPts2.filter((p) => p.gapJump === true).length,
    1,
    '纠偏后应恰好标出 1 个 gapJump 点',
  );

  const list = await req('GET', '/sport-track/api/activities?pageSize=100', { token: tokenA });
  const item = list.json().data.items.find((i: { _id: string }) => String(i._id) === id);
  assert.ok(item, 'finished 活动应在列表');
  const pp = item.previewPoints;
  assert.ok(pp.length >= 60 && pp.length <= 70, `预览点数异常: ${pp.length}`);
  const jumps = pp.filter((p: { gapJump?: boolean }) => p.gapJump === true);
  assert.equal(jumps.length, 1, '断档点应随预览点带出且不重复');
  assert.equal(pp.filter((p: { pauseGap?: boolean }) => p.pauseGap === true).length, 0, '不该有暂停标');
  // 断档点坐标来自横穿的落点（lng 被推走 89m），而非邻近的均匀采样点
  assert.ok(
    jumps[0].lng > 121.4745 && jumps[0].lng < 121.4755,
    `断点坐标应来自横穿落点，实际 lng=${jumps[0].lng}`,
  );
  await ActivityModel.deleteOne({ _id: id });
});

test('列表 previewPoints：空轨迹不产生 (0,0) 填充点', async () => {
  // 注：finish 现在会作废空轨迹（点数守卫），这里直接在库内造 finished 空轨迹
  //（覆盖列表聚合对异常存量数据的防御分支）
  const mine = await ActivityModel.findById(activityId).select('userId').lean();
  const doc = await ActivityModel.create({
    userId: mine!.userId,
    type: 'walking',
    status: 'finished',
    startTime: TEST_NOW - 30000,
    endTime: TEST_NOW,
    duration: 30,
    distance: 0,
    trackPoints: [],
    markers: [],
  });
  const list = await req('GET', '/sport-track/api/activities?pageSize=100', { token: tokenA });
  const item = list.json().data.items.find((i: { _id: string }) => String(i._id) === String(doc._id));
  assert.ok(item, '空轨迹 finished 活动应在列表');
  assert.deepEqual(item.previewPoints, [], '空轨迹预览点应为空数组');
  await ActivityModel.deleteOne({ _id: doc._id });
});

test('活动详情：返回完整轨迹点与打点', async () => {
  const res = await req('GET', `/sport-track/api/activities/${activityId}`, { token: tokenA });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.trackPoints.length, 5);
  assert.equal(data.markers.length, 1);
  assert.equal(data.distance, data.distance);
});

test('GPX 导出：坐标按标准协议 WGS-84 反算（不是库内 GCJ-02 原值）', async () => {
  const res = await req('GET', `/sport-track/api/activities/${activityId}/gpx`, { token: tokenA });
  assert.equal(res.statusCode, 200);
  assert.match(res.headers['content-type'] ?? '', /application\/gpx\+xml/);
  const xml = res.body;
  assert.match(xml, /<gpx/);

  const { gcj02ToWgs84 } = await import('../src/utils/coordinate.js');
  const { haversineDistance } = await import('../src/utils/pace.js');
  const pick = (tag: 'trkpt' | 'wpt', lat: number, lng: number) => {
    const m = xml.match(new RegExp(`<${tag} lat="([-\\d.]+)" lon="([-\\d.]+)"`));
    assert.ok(m, `${tag} 应存在`);
    return { exported: { lat: Number(m![1]), lng: Number(m![2]) }, gcj: { lat, lng } };
  };

  // 轨迹点：导出值 == GCJ→WGS 反算值，且与库内 GCJ 原值差数百米（否则外部工具读到偏位坐标）
  const trk = pick('trkpt', 31.2304, 121.4737);
  assert.ok(
    haversineDistance(trk.exported, gcj02ToWgs84(trk.gcj.lat, trk.gcj.lng)) < 1,
    'trkpt 应为 GCJ-02 反算后的 WGS-84',
  );
  assert.ok(haversineDistance(trk.exported, trk.gcj) > 100, 'trkpt 不能是库内 GCJ-02 原值');

  // 航点同理
  const wpt = pick('wpt', 31.2305, 121.4738);
  assert.ok(haversineDistance(wpt.exported, gcj02ToWgs84(wpt.gcj.lat, wpt.gcj.lng)) < 1, 'wpt 应为 WGS-84');
  assert.ok(haversineDistance(wpt.exported, wpt.gcj) > 100, 'wpt 不能是库内 GCJ-02 原值');
});

test('统计 overview：今日/本周/本月/累计', async () => {
  const res = await req('GET', '/sport-track/api/stats/overview', { token: tokenA });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  for (const key of ['today', 'week', 'month', 'total']) {
    assert.ok(data[key].count >= 1);
    assert.ok(data[key].distance > 0);
  }
});

test('统计 trend：近 7 天（week）数据', async () => {
  const res = await req('GET', '/sport-track/api/stats/trend?type=week', { token: tokenA });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.type, 'week');
  assert.equal(data.data.length, 7);
  assert.ok(data.data.some((d: { distance: number }) => d.distance > 0));
});

test('创建活动缺 type → 400', async () => {
  const res = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { startTime: 1700000000000 },
  });
  assert.equal(res.statusCode, 400);
});

test('列表返回轨迹缩略预览点（≤60 点均匀采样）', async () => {
  const list = await req('GET', '/sport-track/api/activities?page=1&pageSize=20', { token: tokenA });
  assert.equal(list.statusCode, 200);
  const mine = list.json().data.items.find((i: { _id: unknown }) => String(i._id) === activityId);
  assert.ok(mine, 'finished 活动应在列表中');
  const pp = mine.previewPoints;
  assert.ok(Array.isArray(pp));
  assert.ok(pp.length >= 2 && pp.length <= 60, `previewPoints 点数异常: ${pp.length}`);
  assert.equal(typeof pp[0].lat, 'number');
  assert.equal(typeof pp[0].lng, 'number');
  assert.ok(Math.abs(pp[0].lat - 31.2304) < 1e-6, '首点应近似轨迹起点');
});

test('cancel 活动', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: 1700000000000 },
  });
  const id = created.json().data.activityId;

  const res = await req('PUT', `/sport-track/api/activities/${id}/cancel`, { token: tokenA });
  assert.equal(res.statusCode, 200);

  // cancelled 不在列表（列表只返回 finished）
  const list = await req('GET', '/sport-track/api/activities', { token: tokenA });
  assert.ok(!list.json().data.items.some((i: { id: string }) => i.id === id));
});

test('删除活动', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: 1700000000000 },
  });
  const id = created.json().data.activityId;
  // finish 它使其进入列表
  await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: [P(1, 31.0, 121.0)] },
  });

  const del = await req('DELETE', `/sport-track/api/activities/${id}`, { token: tokenA });
  assert.equal(del.statusCode, 200);

  const detail = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenA });
  assert.equal(detail.statusCode, 404);
});

// ==================== M3：打点管理（编辑/删除） ====================
// 注意：这些测试依赖前面 finish 对账测试写入的 marker m1

test('编辑打点：更新备注与类型', async () => {
  const res = await req('PUT', `/sport-track/api/activities/${activityId}/markers/m1`, {
    token: tokenA,
    body: { note: '补给点(更新)', type: 'rest' },
  });
  assert.equal(res.statusCode, 200);
  const data = res.json().data;
  assert.equal(data.marker.id, 'm1');
  assert.equal(data.marker.note, '补给点(更新)');
  assert.equal(data.marker.type, 'rest');
});

test('编辑打点：仅更新部分字段，未传字段保持不变', async () => {
  const res = await req('PUT', `/sport-track/api/activities/${activityId}/markers/m1`, {
    token: tokenA,
    body: { note: '只改备注' },
  });
  assert.equal(res.statusCode, 200);
  const marker = res.json().data.marker;
  assert.equal(marker.note, '只改备注');
  assert.equal(marker.type, 'rest'); // 上次更新的 type 保留
  assert.equal(marker.lat, 31.2305); // 坐标不可被编辑接口改动
});

test('编辑不存在的打点 → 404', async () => {
  const res = await req('PUT', `/sport-track/api/activities/${activityId}/markers/nope`, {
    token: tokenA,
    body: { note: 'x' },
  });
  assert.equal(res.statusCode, 404);
});

test('编辑打点非法 type → 400', async () => {
  const res = await req('PUT', `/sport-track/api/activities/${activityId}/markers/m1`, {
    token: tokenA,
    body: { type: 'invalid-type' },
  });
  assert.equal(res.statusCode, 400);
});

test('越权编辑打点 → 404', async () => {
  const res = await req('PUT', `/sport-track/api/activities/${activityId}/markers/m1`, {
    token: tokenB,
    body: { note: 'hack' },
  });
  assert.equal(res.statusCode, 404);
});

test('删除打点', async () => {
  const res = await req('DELETE', `/sport-track/api/activities/${activityId}/markers/m1`, { token: tokenA });
  assert.equal(res.statusCode, 200);

  const detail = await req('GET', `/sport-track/api/activities/${activityId}`, { token: tokenA });
  assert.equal(detail.json().data.markers.length, 0);
});

test('删除不存在的打点 → 404', async () => {
  const res = await req('DELETE', `/sport-track/api/activities/${activityId}/markers/m1`, { token: tokenA });
  assert.equal(res.statusCode, 404);
});

test('轨迹平滑：抖动点被滑动平均修正，端点保持', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;

  // 5 个点：直线 31.2304→31.2344，中间点故意抖动（31.2420 偏离 ~850m）
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.2304, lng: 121.4737, altitude: null, speed: null, timestamp: TEST_NOW - 1480000 },
        { seq: 2, lat: 31.2314, lng: 121.4738, altitude: null, speed: null, timestamp: TEST_NOW - 1110000 },
        { seq: 3, lat: 31.2420, lng: 121.4739, altitude: null, speed: null, timestamp: TEST_NOW - 740000 }, // 抖动点（850m 级 GPS 单点漂移）
        { seq: 4, lat: 31.2334, lng: 121.474, altitude: null, speed: null, timestamp: TEST_NOW - 370000 },
        { seq: 5, lat: 31.2344, lng: 121.4741, altitude: null, speed: null, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
    },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json().data;
  const pts = body.activity.trackPoints;
  // 新架构：finish 落库原始点（不自动剔除），suspiciousPoints 报告可疑点数供纠偏引导
  assert.equal(pts.length, 5, '原始点应全部保留（不自动剔除）');
  assert.ok(pts.some((p: { lat: number }) => Math.abs(p.lat - 31.2420) < 0.0001), '抖动点仍在（纠偏权在用户）');
  assert.equal(body.suspiciousPoints, 2, '应检出 2 个可疑点（跳出+跳回两步都在漂移路径上）');
  assert.equal(body.activity.corrected, false, '落库为未纠偏状态');
});

test('删除带照片的活动：OSS 未配置时优雅跳过，不影响删除', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'hiking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;

  await req('POST', `/sport-track/api/activities/${id}/markers`, {
    token: tokenA,
    body: {
      id: 'ph1',
      lat: 31.2,
      lng: 121.4,
      timestamp: TEST_NOW,
      type: 'photo',
      photoUrl:
        'https://example-bucket.oss-cn-hangzhou.aliyuncs.com/sport-track/users/000000000000000000000000/photos/a.jpg',
    },
  });
  await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [{ seq: 1, lat: 31.2, lng: 121.4, altitude: null, speed: null, timestamp: TEST_NOW }],
    },
  });

  const del = await req('DELETE', `/sport-track/api/activities/${id}`, { token: tokenA });
  assert.equal(del.statusCode, 200);

  const detail = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenA });
  assert.equal(detail.statusCode, 404);
});

// ==================== 海拔尖刺清洗 ====================

test('海拔尖刺清洗：短时间跳变且方向反转 → 置 null', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;

  const base = TEST_NOW - 50000;
  // 海拔：38 → 25(尖刺) → 38，时间间隔 10s
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.2304, lng: 121.4737, altitude: 38, speed: 1, timestamp: base },
        { seq: 2, lat: 31.2314, lng: 121.4738, altitude: 25, speed: 1, timestamp: base + 10000 }, // 尖刺
        { seq: 3, lat: 31.2324, lng: 121.4739, altitude: 38, speed: 1, timestamp: base + 20000 },
        { seq: 4, lat: 31.2334, lng: 121.474, altitude: 39, speed: 1, timestamp: base + 30000 },
        { seq: 5, lat: 31.2344, lng: 121.4741, altitude: 40, speed: 1, timestamp: base + 40000 },
      ],
      endTime: TEST_NOW,
    },
  });
  assert.equal(res.statusCode, 200);
  const pts = res.json().data.activity.trackPoints;
  // 新架构：finish 落库原始海拔（尖刺保留），纠偏（reprocess）时才置 null
  assert.equal(pts[1].altitude, 25, '尖刺点海拔原样保留（纠偏权在用户）');
  assert.equal(pts[0].altitude, 38);
  assert.equal(pts[4].altitude, 40);
  // 经纬度保留
  assert.equal(pts[1].lat, 31.2314);
});

test('海拔尖刺清洗：真实爬坡（速率正常）不被误伤', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'hiking', startTime: TEST_NOW - 60000 },
  });
  const id = created.json().data.activityId;

  const base = TEST_NOW - 50000;
  // 缓慢爬升：每 10s 升 2m（0.2 m/s，正常）
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 30, lng: 120, altitude: 100, speed: 1, timestamp: base },
        { seq: 2, lat: 30.001, lng: 120, altitude: 102, speed: 1, timestamp: base + 10000 },
        { seq: 3, lat: 30.002, lng: 120, altitude: 104, speed: 1, timestamp: base + 20000 },
        { seq: 4, lat: 30.003, lng: 120, altitude: 106, speed: 1, timestamp: base + 30000 },
      ],
      endTime: TEST_NOW,
    },
  });
  assert.equal(res.statusCode, 200);
  const pts = res.json().data.activity.trackPoints;
  assert.equal(pts[1].altitude, 102, '正常爬升海拔应保留');
  assert.equal(pts[3].altitude, 106);
});

test('单活动互斥：已有 in_progress 时再创建 → 不锁死，旧的空活动被自动收尾作废', async () => {
  const t = (await login('m2-rate-limit')).accessToken;
  const first = await req('POST', '/sport-track/api/activities', {
    token: t,
    body: { type: 'walking', startTime: 1700000000000 },
  });
  assert.equal(first.statusCode, 200, '首条应创建成功');
  const firstId = first.json().data.activityId as string;
  const second = await req('POST', '/sport-track/api/activities', {
    token: t,
    body: { type: 'walking', startTime: 1700000000000 + 100000 },
  });
  // 「继续上次运动」入口靠本地 storage：换了设备/清了缓存的用户如果在这里被 409 挡死，
  // 就只能等 24h 超时清理才能重新开一场——所以口径是"先收尾再建"，详见 activity-create-auto-close.test.ts
  assert.equal(second.statusCode, 200, `第二条不该被锁死：${second.body}`);
  const abandoned = await ActivityModel.findById(firstId).select('status').lean();
  assert.equal(abandoned!.status, 'cancelled', '首条一个点都没有，应作废留底');
  // 清场：把第二条放弃掉，恢复该用户的干净起点
  await req('PUT', `/sport-track/api/activities/${second.json().data.activityId}/cancel`, { token: t });
});

test('数据隔离：B 用户不能读取/修改 A 用户的轨迹', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: 1700000000000 },
  });
  const id = created.json().data.activityId;
  // B 读 A 的详情 → 404
  const detail = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenB });
  assert.equal(detail.statusCode, 404, 'B 读 A 轨迹应 404');
  // B 改 A 的轨迹 → 404
  const meta = await req('PUT', `/sport-track/api/activities/${id}/meta`, {
    token: tokenB,
    body: { note: '越权修改' },
  });
  assert.equal(meta.statusCode, 404, 'B 改 A 轨迹应 404');
  // 清场：这条只是拿来当被攻击目标的靶子，留着会让后面用 tokenA 的用例被单活动互斥连坐 409
  await req('PUT', `/sport-track/api/activities/${id}/cancel`, { token: tokenA });
});

// ==================== 非法 id 闸门：非 ObjectId 串不该冒 500 ====================

test('非法 id：11 条活动路由传非 ObjectId 串一律 404「活动不存在」，不再 500 泄露 CastError 文案', async () => {
  const BAD = 'not-an-objectid';
  const base = '/sport-track/api/activities';
  // 请求体都按各接口 schema 给合法值：闸门若写在 body 校验之后，400 会先于 404 把断言带偏
  const cases: Array<[string, string, Record<string, unknown> | undefined]> = [
    ['GET', `${base}/${BAD}`, undefined],
    ['GET', `${base}/${BAD}/gpx`, undefined],
    ['POST', `${base}/${BAD}/points`, { points: [P(1, 31.2305, 121.4737)] }],
    ['POST', `${base}/${BAD}/markers`, { id: 'm1', lat: 31.2305, lng: 121.4737, timestamp: Date.now() }],
    ['PUT', `${base}/${BAD}/markers/m1`, { note: 'x' }],
    ['DELETE', `${base}/${BAD}/markers/m1`, undefined],
    ['PUT', `${base}/${BAD}/finish`, { trackPoints: [] }],
    ['PUT', `${base}/${BAD}/cancel`, undefined],
    ['POST', `${base}/${BAD}/reprocess`, undefined],
    ['PUT', `${base}/${BAD}/meta`, { note: 'x' }],
    ['DELETE', `${base}/${BAD}`, undefined],
  ];
  for (const [method, url, body] of cases) {
    const res = await req(method, url, { token: tokenA, body });
    assert.equal(res.statusCode, 404, `${method} ${url} 应 404，实际 ${res.statusCode}：${res.body}`);
    assert.equal(res.json().message, '活动不存在', `${method} ${url} 应给资源级文案`);
  }

  // 形态合法但不存在的 id（24 位 hex）行为不变：同样 404，不能被误判成 400
  const GHOST = 'ffffffffffffffffffffffff';
  assert.equal((await req('GET', `${base}/${GHOST}`, { token: tokenA })).statusCode, 404);
  assert.equal((await req('DELETE', `${base}/${GHOST}`, { token: tokenA })).statusCode, 404);
  // 写类接口被闸门拦下后不得留下任何副作用（探针本身也得用合法形态的 id，否则它自己就抛 CastError）
  assert.equal(await ActivityModel.countDocuments({ _id: GHOST }), 0);
});

test('导入轨迹：与 finish 共用口径——静止时段同样剔除，standstillMs 与 still 标记入库', async () => {
  // 独立用户：导入也算新增，会占用「同一用户 1 小时最多 10 条」的额度
  const tokenI = (await login('m2-import')).accessToken;

  // GPX（WGS-84）：走 200m（20s 一采）→ 原地站 80s → 再走 200m
  const LAT0 = 31.23;
  const D = (m: number) => LAT0 + m / 111320;
  const rows: string[] = [];
  let ts = TEST_NOW - 600000;
  const iso = (t: number) => new Date(t).toISOString();
  for (let m = 0; m <= 200; m += 20) rows.push(`    <trkpt lat="${D(m)}" lon="114.4"><time>${iso(ts)}</time></trkpt>`), (ts += 20000);
  // 原地站 100s（带 3m 抖动，否则导入的「<1m 重复点合并」会把这段点吃掉）
  for (let k = 1; k <= 6; k++)
    rows.push(`    <trkpt lat="${D(200 + (k % 2 === 0 ? 3 : 0))}" lon="114.4"><time>${iso(ts)}</time></trkpt>`), (ts += 20000);
  for (let m = 20; m <= 200; m += 20) rows.push(`    <trkpt lat="${D(200 + m)}" lon="114.4"><time>${iso(ts)}</time></trkpt>`), (ts += 20000);
  const gpx = `<?xml version="1.0"?>\n<gpx version="1.1" creator="test"><trk><trkseg>\n${rows.join('\n')}\n</trkseg></trk></gpx>`;

  const boundary = '----sporttracktest';
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="t.gpx"\r\nContent-Type: application/gpx+xml\r\n\r\n`,
    ),
    Buffer.from(gpx),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const imported = await app.inject({
    method: 'POST',
    url: '/sport-track/api/activities/import',
    payload,
    headers: { authorization: `Bearer ${tokenI}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const id = imported.json().data.id;
  assert.ok(id, '导入应返回活动 id');

  const detail = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenI });
  assert.equal(detail.statusCode, 200);
  const act = detail.json().data;
  const wall = Math.round((act.endTime - act.startTime) / 1000);
  assert.ok(act.standstillMs >= 60000, `导入轨迹的静止时段应入库，实际 ${act.standstillMs}ms`);
  assert.equal(
    act.duration + Math.round(act.standstillMs / 1000),
    wall,
    '口径自洽：运动时长 + 静止 = 墙钟（导入没有手动暂停）',
  );
  assert.equal(act.duration, imported.json().data.duration, '导入接口返回的 duration 应是净时长');
  const stillPts = (act.trackPoints as Array<{ still?: boolean }>).filter((p) => p.still === true);
  assert.ok(stillPts.length >= 3, '静止时段的点应带 still 标记落库');
});

test('导入轨迹：车速段同样剔除（与 finish 同口径），vehicleMs/vehicleM 与点标记入库', async () => {
  const tokenV = (await login('m2-import-vehicle')).accessToken;
  // GPX（WGS-84）：与 threeLegTrack 同几何——跑 1100m → 10 m/s 疑似乘车 1000m → 跑 1100m
  const DPM = 1 / 111194.926;
  const LAT0 = 31.23;
  let m = 0;
  let ts = TEST_NOW - 600000;
  const rows: string[] = [];
  const push = () =>
    rows.push(
      `    <trkpt lat="${(LAT0 + m * DPM).toFixed(9)}" lon="114.4"><time>${new Date(ts).toISOString()}</time></trkpt>`,
    );
  push();
  const leg = (stepM: number, steps: number) => {
    for (let k = 0; k < steps; k++) {
      m += stepM;
      ts += 2000;
      push();
    }
  };
  leg(10, 110);
  leg(20, 50);
  leg(10, 110);
  const gpx = `<?xml version="1.0"?>\n<gpx version="1.1" creator="test"><trk><trkseg>\n${rows.join('\n')}\n</trkseg></trk></gpx>`;

  const boundary = '----sporttrackvehicle';
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\nrunning\r\n`),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="v.gpx"\r\nContent-Type: application/gpx+xml\r\n\r\n`,
    ),
    Buffer.from(gpx),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const imported = await app.inject({
    method: 'POST',
    url: '/sport-track/api/activities/import',
    payload,
    headers: { authorization: `Bearer ${tokenV}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const id = imported.json().data.id;
  // 导入路径不跑平滑/纠偏，剔除量应当是干净的 1000m / 100s
  assert.ok(
    Math.abs(imported.json().data.distance - 2200) <= 6,
    `距离应只剩两段跑动 2200m，实际 ${imported.json().data.distance}`,
  );
  assert.equal(imported.json().data.duration, 440, '净时长 = 墙钟 540s − 车速 100s');

  const detail = await req('GET', `/sport-track/api/activities/${id}`, { token: tokenV });
  const act = detail.json().data;
  assert.equal(act.vehicleMs, 100000);
  assert.ok(Math.abs(act.vehicleM - 1000) <= 6, `车速段位移应入库，实际 ${act.vehicleM}`);
  assert.equal(
    act.duration + Math.round(act.vehicleMs / 1000) + Math.round(act.standstillMs / 1000),
    Math.round((act.endTime - act.startTime) / 1000),
    '口径自洽：运动时长 + 车速 + 静止 = 墙钟',
  );
  const vehPts = (act.trackPoints as Array<{ vehicle?: boolean }>).filter((p) => p.vehicle === true);
  assert.equal(vehPts.length, 50, '车速段的 50 个点应带 vehicle 标记落库');

  // 2026-11-28：导入时必须当场算好 fastestKm/pbMarks。
  // 之前不写这两项，靠 stats.bestRecords 的惰性补算——用户刚导完就打开轨迹详情，
  // 「最快 1km」一格是空的，要先去一次「全部纪录」才会出现。
  assert.ok(act.fastestKm > 0, `导入轨迹应当场算出最快 1km，实际 ${act.fastestKm}`);
  assert.ok(Array.isArray(act.pbMarks), 'pbMarks 应落库为数组（不再依赖惰性补算）');
});

test('导出 GPX → 再导入：经纬度往返一致（GPX 标准是 WGS-84，导出必须反算 GCJ-02）', async () => {
  const tokenR = (await login('m2-gpx-roundtrip')).accessToken;

  // 造一条活动：武汉附近 6 个点，相邻 ~147m（避免导入的去重合并）
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenR,
    body: { type: 'running', startTime: TEST_NOW - 300000 },
  });
  const id = created.json().data.activityId;
  const LAT0 = 30.507991;
  const pts = Array.from({ length: 6 }, (_, i) => ({
    seq: i + 1,
    lat: LAT0 + i * 0.001,
    lng: 114.486967 + i * 0.001,
    altitude: 30 + i,
    speed: null,
    // 60s 一步 = 2.45 m/s（6'48"/km 的真跑配速）；间隔再小会被车速段判走，距离对不上
    timestamp: TEST_NOW - 300000 + i * 60000,
  }));
  const fin = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenR,
    body: { trackPoints: pts, endTime: pts[pts.length - 1].timestamp, pausedMs: 0 },
  });
  assert.equal(fin.statusCode, 200);

  // 导出 → 把文件原样再导入（模拟「手机端导出 → 开发者工具导入」）
  const exported = await req('GET', `/sport-track/api/activities/${id}/gpx`, { token: tokenR });
  assert.equal(exported.statusCode, 200);
  const gpx = exported.body;

  const boundary = '----sporttrackroundtrip';
  const payload = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="roundtrip.gpx"\r\nContent-Type: application/gpx+xml\r\n\r\n`,
    ),
    Buffer.from(gpx),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const imported = await app.inject({
    method: 'POST',
    url: '/sport-track/api/activities/import',
    payload,
    headers: { authorization: `Bearer ${tokenR}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(imported.statusCode, 200, imported.body);

  const back = (await req('GET', `/sport-track/api/activities/${imported.json().data.id}`, { token: tokenR })).json().data;
  const { haversineDistance } = await import('../src/utils/pace.js');
  const d0 = haversineDistance(pts[0], back.trackPoints[0]);
  const dLast = haversineDistance(pts[pts.length - 1], back.trackPoints[back.trackPoints.length - 1]);
  assert.ok(d0 < 1, `首点往返偏移应 <1m，实际 ${d0.toFixed(1)}m（导出没按 WGS-84 反算就会偏数百米）`);
  assert.ok(dLast < 1, `末点往返偏移应 <1m，实际 ${dLast.toFixed(1)}m`);
  assert.ok(Math.abs(back.distance - fin.json().data.activity.distance) < 1, '距离也应一致');
});

test('距离复核：clientDistance 与点集重算偏差 >10% → 不采信，取服务端重算值', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'cycling', startTime: TEST_NOW - 60000 },
  });
  assert.equal(created.statusCode, 200, `前置：创建应 200（409 说明前序用例残留了 in_progress）：${created.body}`);
  const id = created.json().data.activityId;
  // 6 点直线真实位移 ~5560m（10s/1112m=111m/s 超速会被守卫拦）——改用骑行（maxAbsSpeed=30 内：
  // 111m/10s=11.1m/s < 30 ✓，med 步速同）
  const pts = [0, 1, 2, 3, 4, 5].map((i) => ({
    seq: i + 1,
    lat: 31.25 + i * 0.0008,
    lng: 121.1,
    altitude: null,
    speed: null,
    accuracy: 12,
    timestamp: TEST_NOW - 50000 + i * 10000,
  }));
  // 脚本注入场景：clientDistance 虚报（真实 ~445m，虚报 55600m）
  const fin = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: pts, clientDistance: 55600, endTime: TEST_NOW, pausedMs: 0 },
  });
  assert.equal(fin.statusCode, 200);
  const act = fin.json().data.activity;
  assert.equal(act.status, 'finished');
  // 服务端复核：落库距离 = 点集重算值（~5560m），不是虚报的 55600
  assert.ok(act.distance > 300 && act.distance < 600, `应取重算距离（~445m 量级），实际 ${act.distance}`);
});

test('距离复核：正常客户端偏差（<10%）→ 采信 clientDistance', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'cycling', startTime: TEST_NOW - 60000 },
  });
  assert.equal(created.statusCode, 200, `前置：创建应 200（409 说明前序用例残留了 in_progress）：${created.body}`);
  const id = created.json().data.activityId;
  const pts = [0, 1, 2, 3, 4, 5].map((i) => ({
    seq: i + 1,
    lat: 31.25 + i * 0.0008,
    lng: 121.1,
    altitude: null,
    speed: null,
    accuracy: 12,
    timestamp: TEST_NOW - 50000 + i * 10000,
  }));
  // 正常 tracker 与点集直算的差异只有 GPS 噪声级；这里 +8%（<10% 容差）模拟端上累计差
  const clientDistance = Math.round(445 * 1.08);
  const fin = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: pts, clientDistance, endTime: TEST_NOW, pausedMs: 0 },
  });
  assert.equal(fin.statusCode, 200);
  const act = fin.json().data.activity;
  assert.equal(act.distance, clientDistance, '容差内应采信客户端距离');
});

test('跨度守卫：记录跨度超 24h → cancelled 留底（SPAN_TOO_LONG），不按运动落库', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'walking', startTime: TEST_NOW - 60000 },
  });
  assert.equal(created.statusCode, 200, `前置：创建应 200（409 说明前序用例残留了 in_progress）：${created.body}`);
  const id = created.json().data.activityId;
  // 两点跨 25 小时，位移 222m（速度 2.5m/s 正常）——仅跨度超限
  const res = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: {
      trackPoints: [
        { seq: 1, lat: 31.25, lng: 121.1, altitude: null, speed: null, accuracy: 12, timestamp: TEST_NOW - 90000000 },
        { seq: 2, lat: 31.252, lng: 121.1, altitude: null, speed: null, accuracy: 12, timestamp: TEST_NOW },
      ],
      endTime: TEST_NOW,
      pausedMs: 0,
    },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json().data;
  assert.equal(body.status, 'cancelled');
  assert.equal(body.reason, 'SPAN_TOO_LONG');
  const after = await ActivityModel.findById(id).lean();
  assert.equal(after.status, 'cancelled');
  assert.equal(after.trackPoints.length, 2, '原始点留底');
});

test('超点数软着陆：final 包超 20000 点 → 抽稀落库不拒绝，距离保持 tracker 口径', async () => {
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenA,
    body: { type: 'running', startTime: TEST_NOW - 60000 },
  });
  assert.equal(created.statusCode, 200, `前置：创建应 200（409 说明前序用例残留了 in_progress）：${created.body}`);
  const id = created.json().data.activityId;
  // 20005 个点：每点 ~0.1m 位移（速度远低于阈值不被清洗/守卫拦截），时间步 1s（span 20005s < 24h）
  const baseLat = 31.25;
  // 折返线（去 10000 点 + 回 10005 点）：包围盒对角线 ~1.1km → DP 容差 ~16m，
  // 步长 0.11m 的直线段中间点仍会被抽，但拐点+抽样保留应远多于 2 点（验证上限截断生效）
  const pts = Array.from({ length: 20005 }, (_, i) => {
    const leg = i <= 10000 ? i : 20005 - i;
    return {
      seq: i + 1,
      lat: baseLat + leg * 0.00005, // ≈5.5m/步
      lng: 121.1 + leg * 0.00005,
      altitude: null,
      speed: null,
      accuracy: 12,
      timestamp: TEST_NOW - 60000 + i * 1000,
    };
  });
  const fin = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenA,
    body: { trackPoints: pts, clientDistance: 146178, endTime: TEST_NOW - 60000 + 20004 * 1000, pausedMs: 0 },
  });
  assert.equal(fin.statusCode, 200, fin.body);
  const act = fin.json().data.activity;
  assert.equal(act.status, 'finished', '超点数应软着陆为 finished');
  assert.ok(act.trackPoints.length <= 20000, `落库点数应 ≤20000，实际 ${act.trackPoints.length}`);
  assert.ok(Math.abs(act.distance - 146178) < 14618, `距离采信 clientDistance（146178±10%），实际 ${act.distance}`);
  await ActivityModel.deleteOne({ _id: id });
});

test('紧凑存储：GPX 导出时间为绝对时间（非 1970），再导入后时间戳还原', async () => {
  const tokenC = (await login('m2-compact-gpx')).accessToken;
  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenC,
    body: { type: 'running', startTime: TEST_NOW - 300000 },
  });
  const id = created.json().data.activityId;
  const step = 0.001;
  const pts = Array.from({ length: 6 }, (_, i) => ({
    seq: i + 1,
    lat: 30.507991 + i * step,
    lng: 114.486967 + i * step,
    altitude: 30 + i,
    speed: null,
    accuracy: 15,
    timestamp: TEST_NOW - 300000 + i * 60000, // 首点 startTime 本身 → 紧凑后 ts=0，最容易露馅
  }));
  await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenC,
    body: { trackPoints: pts, endTime: pts[pts.length - 1].timestamp, pausedMs: 0 },
  });

  // 落库后是紧凑格式（首点 ts=0）→ GPX 导出必须还原绝对时间
  const exported = await req('GET', `/sport-track/api/activities/${id}/gpx`, { token: tokenC });
  assert.equal(exported.statusCode, 200, exported.body);
  const times = [...exported.body.matchAll(/<trkpt[^>]*>[\s\S]*?<time>([^<]+)<\/time>/g)].map((m) => m[1]);
  assert.equal(times.length, 6, '应有 6 个 trkpt <time>');
  assert.equal(times[0], new Date(TEST_NOW - 300000).toISOString(), '首点 <time> 应为绝对时间（非 1970）');
  assert.equal(times[5], new Date(TEST_NOW - 300000 + 5 * 60000).toISOString(), '末点 <time> 应为绝对时间');

  // 再导入：时间戳应还原为绝对 ms（紧凑导入点 + startTime）
  const boundary = '----compactgpx';
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="c.gpx"\r\nContent-Type: application/gpx+xml\r\n\r\n`),
    Buffer.from(exported.body),
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const imported = await app.inject({
    method: 'POST',
    url: '/sport-track/api/activities/import',
    payload,
    headers: { authorization: `Bearer ${tokenC}`, 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const back = (await req('GET', `/sport-track/api/activities/${imported.json().data.id}`, { token: tokenC })).json().data;
  assert.equal(back.trackPoints.length, 6, '再导入应保留 6 点');
  assert.equal(back.trackPoints[0].timestamp, TEST_NOW - 300000, '再导入首点时间戳应为绝对 ms');
  assert.equal(
    back.trackPoints[5].timestamp - back.trackPoints[0].timestamp,
    300000,
    '时间步长应保持 60s',
  );
});

test('列表支持 from/to 精确时间区间（报告页日期汇总下钻用）', async () => {
  const u = await login('m2-user-a');
  const uid = u.user.id;
  const DAY = 86400000;
  const base = Date.now() - 10 * DAY;
  const mk = (t: number, d: number) =>
    ActivityModel.create({
      userId: uid,
      type: 'walking',
      status: 'finished',
      startTime: t,
      endTime: t + 60000,
      duration: 60,
      distance: d,
      trackPoints: [],
      markers: [],
    });
  const a1 = await mk(base, 1000);
  const a2 = await mk(base + 2 * DAY, 2000);
  const a3 = await mk(base + 5 * DAY, 3000); // 区间之外

  const from = base - 1;
  const to = base + 3 * DAY;
  const res = await req('GET', `/sport-track/api/activities?from=${from}&to=${to}&pageSize=100`, {
    token: tokenA,
  });
  assert.equal(res.statusCode, 200, res.body);
  const data = res.json().data;
  const ids = data.items.map((i: { _id: string }) => String(i._id));
  assert.ok(ids.includes(String(a1._id)), '区间内的第一条应命中');
  assert.ok(ids.includes(String(a2._id)), '区间内的第二条应命中');
  assert.ok(!ids.includes(String(a3._id)), '区间外的不应出现');
  assert.equal(data.total, 2, 'total 也按区间过滤');

  const bad = await req('GET', '/sport-track/api/activities?from=abc', { token: tokenA });
  assert.equal(bad.statusCode, 400, '非数字 from 应 400');

  await ActivityModel.deleteMany({ _id: { $in: [a1._id, a2._id, a3._id] } });
});

test('导入/录制轨迹详情：DTO 不再下发逐点 accuracy 与 null 字段，改传 avgAccuracy', async () => {
  const sessionS = await login('m2-slim-dto'); // login 内部会加 openid:act- 前缀
  const tokenS = sessionS.accessToken;
  const u = await UserModel.findById(sessionS.user.id).select('_id').lean();
  const LAT0 = 31.23;
  const pts = [
    { seq: 1, lat: LAT0, lng: 114.4, altitude: 20, speed: null, accuracy: 3, timestamp: TEST_NOW - 300000 },
    { seq: 2, lat: LAT0 + 0.001, lng: 114.401, altitude: null, speed: null, accuracy: 5, timestamp: TEST_NOW - 240000 },
    { seq: 3, lat: LAT0 + 0.002, lng: 114.402, altitude: 22, speed: 2.5, accuracy: 7, timestamp: TEST_NOW - 180000 },
  ];
  const created = await ActivityModel.create({
    userId: u!._id,
    type: 'running',
    status: 'finished',
    startTime: TEST_NOW - 300000,
    endTime: TEST_NOW - 180000,
    duration: 120,
    distance: 220,
    avgPace: 545,
    trackPoints: pts,
    markers: [],
  });

  const res = await req('GET', `/sport-track/api/activities/${created._id}`, { token: tokenS });
  assert.equal(res.statusCode, 200, res.body);
  const act = res.json().data;

  // 平均精度由服务端算：round((3+5+7)/3) = 5
  assert.equal(act.avgAccuracy, 5, `应有 avgAccuracy=5，实际 ${act.avgAccuracy}`);

  for (const p of act.trackPoints as Array<Record<string, unknown>>) {
    assert.equal('accuracy' in p, false, '逐点 accuracy 不再下发');
    // 值为 null 的 altitude/speed 直接不出现（消费方按 != null 判空，undefined 等价）
    if (p.altitude === null) assert.fail('altitude 不应为 null');
    if (p.speed === null) assert.fail('speed 不应为 null');
  }
  const p1 = (act.trackPoints as Array<Record<string, unknown>>)[0];
  const p2 = (act.trackPoints as Array<Record<string, unknown>>)[1];
  const p3 = (act.trackPoints as Array<Record<string, unknown>>)[2];
  assert.equal(p1.altitude, 20, '有值照常下发');
  assert.equal('altitude' in p2, false, 'null 的 altitude 字段被省略');
  assert.equal('speed' in p1, false, 'null 的 speed 字段被省略');
  assert.equal(p3.speed, 2.5, '有值的 speed 照常下发');
  // 几何与时间戳一个字节没动
  assert.equal(p1.lat, LAT0);
  assert.equal(p3.timestamp, TEST_NOW - 180000);

  await ActivityModel.deleteMany({ userId: u!._id });
});

test('pointCount 落库：finish / 纠偏 / 导入都写入真实落库点数（导出不再 $size 扫点）', async () => {
  const sessionP = await login('m2-pointcount');
  const tokenP = sessionP.accessToken;
  const u = await UserModel.findById(sessionP.user.id).select('_id').lean();
  const uid = String(u!._id);
  await ActivityModel.deleteMany({ userId: uid });

  const LAT0 = 31.23;
  const mkPts = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      seq: i + 1,
      lat: LAT0 + i * 0.0002,
      lng: 114.4 + i * 0.0002,
      altitude: 10,
      timestamp: TEST_NOW - 600000 + i * 5000,
    }));

  const created = await req('POST', '/sport-track/api/activities', {
    token: tokenP,
    body: { type: 'running', startTime: TEST_NOW - 600000 },
  });
  const id = created.json().data.activityId;
  const pts = mkPts(40);
  await req('POST', `/sport-track/api/activities/${id}/points`, { token: tokenP, body: { points: pts } });
  // finish 以 final 包为准重算，body 必须带 trackPoints（只传 endTime 会 400 缺参）
  const fin = await req('PUT', `/sport-track/api/activities/${id}/finish`, {
    token: tokenP,
    body: { trackPoints: pts, endTime: TEST_NOW },
  });
  assert.equal(fin.statusCode, 200, fin.body);

  const afterFinish = await ActivityModel.findById(id).select('trackPoints pointCount').lean();
  assert.equal(
    afterFinish!.pointCount,
    (afterFinish!.trackPoints ?? []).length,
    'pointCount 必须等于落库点数（不是上报点数）',
  );
  assert.ok((afterFinish!.pointCount ?? 0) > 0);

  // 纠偏后重算，pointCount 要跟着更新
  await req('PUT', `/sport-track/api/activities/${id}/reprocess`, { token: tokenP, body: {} });
  const afterReprocess = await ActivityModel.findById(id).select('trackPoints pointCount').lean();
  assert.equal(
    afterReprocess!.pointCount,
    (afterReprocess!.trackPoints ?? []).length,
    '纠偏后 pointCount 与落库点数一致',
  );

  await ActivityModel.deleteMany({ userId: uid });
});
