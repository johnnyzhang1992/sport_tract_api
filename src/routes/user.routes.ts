import type { FastifyInstance } from 'fastify';
import { Types } from 'mongoose';
import { UserModel } from '../models/user.model.js';
import { WeightLogModel } from '../models/weight-log.model.js';
import { checkImage, checkText } from '../services/wechat-sec.js';
import { getAvatarUrl } from '../services/oss.js';
import { UpdateMeSchema } from '../utils/validators.js';
import { assertConfirmWord, purgeUser, EMPTY_NICKNAME_CONFIRM_WORD } from '../services/account-deletion.js';
import { recordAccountDeletion } from '../services/account-audit.js';
import { success } from '../utils/response.js';
import { AppError } from '../utils/app-error.js';

/** 头像 URL 签名（bucket 私有，展示需签名 URL；未配置 OSS 时原样返回）
 * 一律走方图缩略档：端上最大展示位是个人页 200rpx 圆头像，原图是几百倍流量 */
function signAvatar(url: string): string {
  return url ? getAvatarUrl(url) : '';
}

/** 用户资料路由：GET/PUT /api/users/me（仅本人）+ 图片合规检测 */
export async function userRoutes(fastify: FastifyInstance) {
  fastify.get('/me', { onRequest: [fastify.authenticate] }, async (request) => {
    const user = await UserModel.findById(request.user.userId);
    if (!user) {
      throw new AppError(404, '用户不存在');
    }
    return success({
      id: String(user._id),
      uid: user.uid,
      nickname: user.nickname,
      avatarUrl: signAvatar(user.avatarUrl),
      avatarPreset: user.avatarPreset ?? '',
      gender: user.gender,
      weightKg: user.weightKg,
      heightCm: user.heightCm,
      profileCompleted: user.profileCompleted ?? false,
      role: user.role ?? 'user', // 站内角色（admin=运营者，小程序据此显示运营中心入口）
      settings: user.settings,
      createdAt: user.createdAt,
    });
  });

  fastify.put('/me', { onRequest: [fastify.authenticate] }, async (request) => {
    const body = UpdateMeSchema.parse(request.body);

    // 昵称合规检测（微信 msgSecCheck v2，scene=2 用户资料；未配置/异常时降级放行）
    if (body.nickname) {
      const user = await UserModel.findById(request.user.userId);
      const sec = await checkText(body.nickname, user?.openid);
      if (sec.risky) {
        throw new AppError(400, '昵称包含不当内容，请更换后再试', { code: 'NICKNAME_RISKY' });
      }
    }

    // 体重变化趋势：更新前读取旧体重，若本次体重与旧值不同则插入体重记录
    if (typeof body.weightKg === 'number') {
      const prev = await UserModel.findById(request.user.userId).select('weightKg').lean();
      const prevWeight = prev?.weightKg ?? null;
      if (prevWeight === null || Math.abs(prevWeight - body.weightKg) >= 0.1) {
        await WeightLogModel.create({
          userId: request.user.userId,
          weightKg: body.weightKg,
        });
      }
    }

    // 完善资料标记：本次提交包含身高/体重 → 视为已完善（前端引导弹窗不再触发）
    // 注：不能拿 weight/height 是否有值判断 —— 模型默认值 60/170 对新用户永远非空
    const patch: Record<string, unknown> = { ...body };
    if (typeof body.weightKg === 'number' || typeof body.heightCm === 'number') {
      patch.profileCompleted = true;
    }

    // 老版本兼容（2026-11-07）：新版前端已下线「默认运动类型」，保存时不再回传 defaultType。
    // settings 是整体 $set——若放任缺省，新版一保存就会把老客户端存的偏好抹掉（或回落成模型默认）。
    // 这里显式保留：新客户端没带 defaultType 时沿用库里的旧值，老版本随时回来都能读到自己的偏好。
    if (body.settings && body.settings.defaultType === undefined) {
      const cur = await UserModel.findById(request.user.userId).select('settings.defaultType').lean();
      const stored = (cur?.settings as { defaultType?: string } | undefined)?.defaultType;
      if (stored) body.settings.defaultType = stored;
    }
    // 展示运动数据开关已并入隐私模式（2026-11-09），新客户端保存时不再回传 showSportData——
    // settings 是整体 $set，这里显式保留库里的旧值：老用户「已关闭」的状态不会被保存动作重置成默认 true。
    if (body.settings && body.settings.showSportData === undefined) {
      const cur = await UserModel.findById(request.user.userId).select('settings.showSportData').lean();
      const stored = (cur?.settings as { showSportData?: boolean } | undefined)?.showSportData;
      if (stored !== undefined) body.settings.showSportData = stored;
    }

    const user = await UserModel.findByIdAndUpdate(
      request.user.userId,
      { $set: patch },
      { returnDocument: 'after', runValidators: true },
    );
    if (!user) {
      throw new AppError(404, '用户不存在');
    }

    return success(
      {
        id: String(user._id),
        uid: user.uid,
        nickname: user.nickname,
        avatarUrl: signAvatar(user.avatarUrl),
        avatarPreset: user.avatarPreset ?? '',
        gender: user.gender,
        weightKg: user.weightKg,
        heightCm: user.heightCm,
        profileCompleted: user.profileCompleted ?? false,
        settings: user.settings,
      },
      '更新成功',
    );
  });

  /**
   * 图片合规检测（imgSecCheck，≤1MB）
   * 供前端直传 OSS 前调用：检测通过再上传，违规直接拒绝
   * 未配置微信接口时降级放行（skipped=true），不阻塞本地联调
   */
  fastify.post('/check-image', { onRequest: [fastify.authenticate] }, async (request) => {
    const file = await request.file();
    if (!file) {
      throw new AppError(400, '未上传图片');
    }
    const buf = await file.toBuffer();
    if (buf.length > 1024 * 1024) {
      throw new AppError(400, '图片不能超过 1MB', { code: 'IMAGE_TOO_LARGE' });
    }

    const user = await UserModel.findById(request.user.userId);
    const result = await checkImage(buf, user?.openid, file.filename);
    return success(result, '检测完成');
  });

  // 体重变化趋势：最近 N 条（时间倒序）
  // 体重变化趋势：按维度（today/week/month/year）返回记录（时间倒序）
  fastify.get('/weight-logs', { onRequest: [fastify.authenticate] }, async (request) => {
    const q = request.query as { range?: string; limit?: string; bucket?: string; year?: string };
    // bucket=month（2026-11-28）：按月取该月最后一条。range=all 时记录可能有上千条，
    // 逐条返回会被 limit 截断（前端的「全部」趋势就成了最近 200 条），按月聚合才是趋势该有的粒度。
    if (q.bucket === 'month') {
      const aggPromise = WeightLogModel.aggregate<{ _id: string; weightKg: number; createdAt: number }>([
        // aggregate 不做 schema 类型转换：userId 是 ObjectId，直接传 string 会一条都匹配不到
        { $match: { userId: new Types.ObjectId(request.user.userId) } },
        { $sort: { createdAt: 1 } },
        {
          $group: {
            _id: {
              $dateToString: { format: '%Y-%m', date: { $toDate: '$createdAt' }, timezone: '+08:00' },
            },
            weightKg: { $last: '$weightKg' },
            createdAt: { $last: '$createdAt' },
          },
        },
        // 与 range 模式一致返回**时间倒序**：前端统一按 items[0] 当「最新一条」
        { $sort: { _id: -1 } },
      ]);
      // total 给「全部记录数」而不是月数：页面上的「累计记录」要的是称重次数（月数是 105、次数是 1332）
      const [rows, total] = await Promise.all([
        aggPromise,
        WeightLogModel.countDocuments({ userId: request.user.userId }),
      ]);
      return success({
        items: rows.map((r) => ({ month: r._id, weightKg: r.weightKg, createdAt: r.createdAt })),
        total,
        bucket: 'month',
      });
    }
    const limit = Math.min(Number(q.limit) || 200, 1000);
    const filter: Record<string, unknown> = { userId: request.user.userId };
    // year=2023（2026-11-28）：只看某一自然年。原来的档位只有「今年 / 全部」，
    // 「全部」是全期按月取样，历史某一年在曲线上只是很小一段，没法聚焦。
    // 与 range 互斥：year 优先。
    const yearParam = Number(q.year);
    if (Number.isInteger(yearParam) && yearParam >= 2000 && yearParam <= 2100) {
      filter.createdAt = {
        $gte: Date.parse(`${yearParam}-01-01T00:00:00+08:00`),
        $lt: Date.parse(`${yearParam + 1}-01-01T00:00:00+08:00`),
      };
    } else if (q.year !== undefined) {
      throw new AppError(400, '年份超出范围（2000-2100）');
    } else if (q.range && q.range !== 'all') {
      const now = Date.now();
      const DAY = 86400000;
      const start =
        q.range === 'today'
          ? new Date(new Date(now).setHours(0, 0, 0, 0)).getTime()
          : q.range === 'week'
            ? now - 7 * DAY
            : q.range === 'month'
              ? now - 30 * DAY
              : now - 365 * DAY;
      filter.createdAt = { $gte: start };
    }
    // total 是「该区间内的全部记录数」——items 受 limit 截断，而页面上的「记录次数」
    // 要的是真实总数（2026-11-28：原来前端拿 items.length，选「本月」时显示的其实是本月条数）
    const [logs, total] = await Promise.all([
      WeightLogModel.find(filter).sort({ createdAt: -1 }).limit(limit).lean(),
      WeightLogModel.countDocuments(filter),
    ]);
    return success({
      items: logs.map((l) => ({ weightKg: l.weightKg, createdAt: l.createdAt })),
      total,
    });
  });

  // 体重月历（2026-11-28）：某月每天的体重，给体重趋势页的日历格
  // 同一天多次称重取**最后一条**（同一天内以最新为准，与「最新体重」口径一致）
  fastify.get('/weight-calendar', { onRequest: [fastify.authenticate] }, async (request) => {
    const q = request.query as { year?: string; month?: string };
    const year = Number(q.year);
    const month = Number(q.month);
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new AppError(400, '年份超出范围（2000-2100）');
    }
    if (!Number.isInteger(month) || month < 1 || month > 12) {
      throw new AppError(400, '月份需在 1-12 之间');
    }
    const pad2 = (n: number) => String(n).padStart(2, '0');
    const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
    // createdAt 是毫秒时间戳；按月区间 [月初 00:00(东八区), 下月初 00:00) 过滤
    const startMs = Date.parse(`${year}-${pad2(month)}-01T00:00:00+08:00`);
    const endMs = Date.parse(`${year}-${pad2(month)}-${pad2(lastDay)}T23:59:59.999+08:00`) + 1;

    const logs = await WeightLogModel.find({
      userId: request.user.userId,
      createdAt: { $gte: startMs, $lt: endMs },
    })
      .select({ weightKg: 1, createdAt: 1 })
      .sort({ createdAt: 1 })
      .lean();

    // 按东八区自然日分组，取当天最后一条
    const byDay = new Map<string, { weightKg: number; createdAt: number }>();
    for (const l of logs) {
      const day = new Date(Number(l.createdAt) + 8 * 3600 * 1000).toISOString().slice(0, 10);
      byDay.set(day, { weightKg: Number(l.weightKg), createdAt: Number(l.createdAt) });
    }
    const days = [...byDay.entries()]
      .map(([date, v]) => ({ date, weightKg: Math.round(v.weightKg * 10) / 10 }))
      .sort((a, b) => a.date.localeCompare(b.date));

    const values = days.map((d) => d.weightKg);
    return success({
      year,
      month,
      days,
      /** 有记录的天数 */
      count: days.length,
      /** 当月最后一次称重；没记录为 null */
      latest: days.length ? days[days.length - 1].weightKg : null,
      min: values.length ? Math.min(...values) : null,
      max: values.length ? Math.max(...values) : null,
    });
  });

  /**
   * 账号注销（2026-11-17）：删除本人全部业务数据并移除账号。
   * 需二次确认——请求体 `confirm` 必须是当前昵称（宽松匹配：忽略首尾空格与大小写）；
   * 从没设过昵称的账号用固定词「注销」确认。
   * 支付订单保留（对账/审计），其余数据全部删除，不可恢复。
   */
  fastify.post('/me/deactivate', { onRequest: [fastify.authenticate] }, async (request, reply) => {
    const userId = request.user.userId;
    const user = await UserModel.findById(userId);
    if (!user) throw new AppError(404, '用户不存在');

    /*
     * 特殊账号保护（2026-11-17）：站内管理员不能自助注销。
     * 理由：管理员账号绑着运营排障与每日数据统计通知（role='admin' 才收），
     * 一键删号后数据不可恢复、也没法从后台重建（admins 后台账号与用户账号是两套，
     * 但 uid 会永久空号）。要注销管理员账号请运维在库里处理。
     */
    if (user.role === 'admin') {
      throw new AppError(400, '管理员账号不能自助注销，请联系运维处理', { code: 'ACCOUNT_PROTECTED' });
    }

    const body = (request.body ?? {}) as { confirm?: unknown };
    // 校验放在删除之前：不匹配直接 400，绝不进入删除流程
    assertConfirmWord(body.confirm, user.nickname);

    /*
     * 注销前先把留痕要用的字段抓下来（purge 之后 users 文档就没了）。
     * openid 只用于算哈希，落库的是 HMAC —— 见 services/account-audit.ts。
     */
    const snapshot = {
      userId,
      uid: Number(user.uid ?? 0),
      openid: String(user.openid ?? ''),
      nickname: String(user.nickname ?? ''),
      createdAt: Number((user as unknown as { createdAt?: Date }).createdAt?.getTime?.() ?? 0),
      ip: request.ip,
      platform: String((request.headers['x-platform'] as string) ?? ''),
      system: String((request.headers['x-system'] as string) ?? ''),
      appVersion: String((request.headers['x-app-version'] as string) ?? ''),
    };

    const stats = await purgeUser(userId);
    // 只记条数，不记明细内容（避免日志里留个人数据）
    request.log.info({ userId, ...stats }, '[users] 账号已注销');

    /*
     * 审计留痕 + 防刷计数：账号已删，但这张表只追加、不随用户删除。
     * 写失败**不能让注销失败**（用户数据已经删了，再回 500 只会让人以为没注销成功、反复重试）；
     * 记 error 日志，由运维补录——留痕是运维诉求，注销是用户权利，后者优先。
     */
    let deletionSeq = 0;
    try {
      const rec = await recordAccountDeletion({ ...snapshot, stats });
      deletionSeq = rec.seq;
      request.log.info({ userId, seq: rec.seq }, '[users] 注销留痕已写入');
    } catch (err) {
      request.log.error({ userId, err: (err as Error).message }, '[users] 注销留痕写入失败（不影响注销结果）');
    }

    return reply.send(success({ deleted: true, seq: deletionSeq }));
  });
}
