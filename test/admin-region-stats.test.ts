/**
 * 管理端地区分布（GET /admin/region-stats）。
 *
 * 2026-11-30 重写：原来拉全部 finished 轨迹的**所有点**进内存（生产 2021 条 / 230MB），
 * 每条只用首点算省市，实测 6.5s；改成聚合落库的 startProvince/startCity，
 * 只有落库字段为空的少数轨迹才回读 trackPoints 兜底。
 *
 * 本文件钉住三件事：
 * 1. 落库字段直接聚合（不碰 trackPoints）
 * 2. 落库为空的轨迹走兜底，结果不丢
 * 3. 排序与 top20 截断
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { AdminModel, hashPassword } from '../src/models/admin.model.js';
import { UserModel } from '../src/models/user.model.js';
import { ActivityModel } from '../src/models/activity.model.js';

const ADMIN_USER = 'region-stats-admin';
const ADMIN_PASS = 'region-stats-pass-123';
const OPENID = 'openid:regionstats_user';

let app: FastifyInstance;
let adminToken = '';
let userId = '';

const NOW = Date.now();

before(async () => {
  app = await buildApp({ logger: false });
  await app.ready();

  const existing = await AdminModel.findOne({ username: ADMIN_USER });
  if (existing) {
    existing.passwordHash = await hashPassword(ADMIN_PASS);
    await existing.save();
  } else {
    await AdminModel.create({ username: ADMIN_USER, passwordHash: await hashPassword(ADMIN_PASS) });
  }
  const login = await app.inject({
    method: 'POST',
    url: '/sport-track/api/admin/login',
    payload: { username: ADMIN_USER, password: ADMIN_PASS },
  });
  adminToken = login.json().data.token;
  assert.ok(adminToken);

  const u = await app.inject({ method: 'POST', url: '/sport-track/api/auth/login', payload: { code: OPENID } });
  userId = u.json().data.user.id;
  await ActivityModel.deleteMany({ userId });

  // 落库省市齐全的 3 条（武汉 2 + 广州 1）
  for (const [province, city] of [
    ['湖北省', '武汉市'],
    ['湖北省', '武汉市'],
    ['广东省', '广州市'],
  ] as const) {
    await ActivityModel.create({
      userId,
      type: 'running',
      status: 'finished',
      startTime: NOW - 3600_000,
      endTime: NOW - 1800_000,
      duration: 1800,
      distance: 5000,
      trackPoints: [{ seq: 1, lat: 30.5, lng: 114.3, timestamp: NOW - 3600_000 }],
      startProvince: province,
      startCity: city,
      provinces: [province],
      markers: [],
    });
  }

  // 落库省市为空的 1 条（2026-09 前的老轨迹）→ 必须走 trackPoints 兜底，不能丢
  await ActivityModel.create({
    userId,
    type: 'running',
    status: 'finished',
    startTime: NOW - 7200_000,
    endTime: NOW - 6000_000,
    duration: 1200,
    distance: 3000,
    // 北京天安门附近，保证 locateRegion 能定位
    trackPoints: [{ seq: 1, lat: 39.9087, lng: 116.3975, timestamp: NOW - 7200_000 }],
    markers: [],
  });
});

after(async () => {
  await ActivityModel.deleteMany({ userId });
  await UserModel.deleteMany({ _id: userId });
  await AdminModel.deleteMany({ username: ADMIN_USER });
  await app.close();
});

async function regionStats() {
  const res = await app.inject({
    method: 'GET',
    url: '/sport-track/api/admin/region-stats',
    headers: { authorization: `Bearer ${adminToken}` },
  });
  assert.equal(res.statusCode, 200, res.body);
  return res.json().data as {
    provinces: Array<{ name: string; count: number }>;
    cities: Array<{ name: string; province: string; count: number }>;
  };
}

test('RS-1 落库省市直接聚合；降序；top20 截断', async () => {
  const d = await regionStats();
  const prov = Object.fromEntries(d.provinces.map((x) => [x.name, x.count]));
  // 至少包含本用例的计数（共享测试库里可能还有别的轨迹）
  assert.ok(prov['湖北省'] >= 2, `湖北省应 >=2，实际 ${prov['湖北省']}`);
  assert.ok(prov['广东省'] >= 1, `广东省应 >=1，实际 ${prov['广东省']}`);
  assert.ok(d.provinces.length <= 20, '省份 top20 截断');
  assert.ok(d.cities.length <= 20, '城市 top20 截断');
  // 降序
  const counts = d.provinces.map((x) => x.count);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a), '省份按 count 降序');
});

test('RS-2 落库省市为空的轨迹走 trackPoints 兜底，不会被丢掉', async () => {
  const d = await regionStats();
  const city = d.cities.find((x) => x.name === '北京市');
  assert.ok(city, `缺落库字段的轨迹应被兜底计入「北京市」，实际城市列表：${d.cities.map((c) => c.name).join(',')}`);
  assert.equal(city.province, '北京市', '兜底也要带出省份');
  const prov = d.provinces.find((x) => x.name === '北京市');
  assert.ok(prov, '兜底的轨迹同样计入省份');
  assert.ok(city.count >= 1);
});

test('RS-3 未登录 401', async () => {
  const res = await app.inject({ method: 'GET', url: '/sport-track/api/admin/region-stats' });
  assert.equal(res.statusCode, 401);
});