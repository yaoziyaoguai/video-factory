import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { AgentDatabase } from "./db.js";

const tables = ["text_model_versions", "ark_video_configuration_versions", "additional_media_versions", "free_service_settings"] as const;
const sentinel = "Frame credential store v1";
let warned = false;

function cipherFor(secret: string) {
  if (Buffer.byteLength(secret) < 32) throw new Error("FRAME_CREDENTIAL_SECRET 至少需要 32 字节随机密钥。");
  const key = Buffer.from(hkdfSync("sha256", secret, "frame/credentials/v1", "sqlite-api-key", 32));
  return {
    seal(value: string): string {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return ["enc", "v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(":");
    },
    open(value: string): string {
      const match = /^enc:v1:([\w-]{16}):([\w-]{22}):([\w-]*)$/.exec(value);
      if (!match) throw new Error("凭据密文格式不正确。");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(match[1]!, "base64url"), { authTagLength: 16 });
      const tag = Buffer.from(match[2]!, "base64url");
      const payload = Buffer.from(match[3]!, "base64url");
      if (tag.toString("base64url") !== match[2] || payload.toString("base64url") !== match[3]) throw new Error("凭据密文格式不正确。");
      decipher.setAuthTag(tag);
      const first = decipher.update(payload);
      try { return Buffer.concat([first, decipher.final()]).toString("utf8"); }
      catch (cause) { throw new Error("凭据认证失败，请检查密钥或恢复完整的凭据记录。", { cause }); }
    },
  };
}

const SEALED_PREFIX = "enc:v1:";

function hasTable(db: AgentDatabase, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasColumn(db: AgentDatabase, tableName: string, columnName: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>;
  return cols.some(col => col.name === columnName);
}

function rewriteKeys(db: AgentDatabase, transform: (value: string) => string, options?: { isRotation?: boolean }): void {
  const isRotation = options?.isRotation === true;
  for (const table of tables) {
    const update = db.prepare(`UPDATE ${table} SET api_key=? WHERE rowid=?`);
    const rows = db.prepare(`SELECT rowid,api_key FROM ${table} WHERE api_key IS NOT NULL`).all() as { rowid: number; api_key: string }[];
    for (const row of rows) update.run(transform(row.api_key), row.rowid);
  }
  const connections = db.prepare("SELECT id,json_extract(configuration_json,'$.apiKey') AS key FROM provider_connections WHERE json_extract(configuration_json,'$.apiKey') IS NOT NULL").all() as { id: string; key: string }[];
  const update = db.prepare("UPDATE provider_connections SET configuration_json=json_set(configuration_json,'$.apiKey',?) WHERE id=?");
  for (const row of connections) update.run(transform(row.key), row.id);

  // 国内分发投递单与命令回执同样包含敏感能力票据，纳入主密钥迁移与轮换事务（旧 schema 迁移场景按表与列存在性保护）。
  if (hasTable(db, "social_publish_dispatches")) {
    const hasDispatchTicketCol = hasColumn(db, "social_publish_dispatches", "dispatch_ticket");
    const hasAssetsJsonCol = hasColumn(db, "social_publish_dispatches", "assets_json");
    const rows = db.prepare(
      "SELECT dispatch_id, video_ticket, targets_json FROM social_publish_dispatches WHERE (video_ticket IS NOT NULL AND video_ticket != 'expired') OR targets_json IS NOT NULL",
    ).all() as { dispatch_id: string; video_ticket: string | null; targets_json: string | null }[];
    const updateTicket = db.prepare("UPDATE social_publish_dispatches SET video_ticket=? WHERE dispatch_id=?");
    const updateTargets = db.prepare("UPDATE social_publish_dispatches SET targets_json=? WHERE dispatch_id=?");
    for (const row of rows) {
      if (row.video_ticket !== null && row.video_ticket !== "expired") {
        // 首次密封跳过已有 enc:v1: 防双重加密；轮换时原样交给 transform，保留密文认证失败报错。
        const nextTicket = !isRotation && row.video_ticket.startsWith(SEALED_PREFIX)
          ? row.video_ticket
          : transform(row.video_ticket);
        if (nextTicket !== row.video_ticket) updateTicket.run(nextTicket, row.dispatch_id);
      }
      if (row.targets_json !== null) {
        // 已过期并脱敏清扫后的 targets_json 以明文 JSON 保存，轮换时仅重加密 enc:v1: 密文。
        const nextTargets = row.targets_json.startsWith(SEALED_PREFIX)
          ? (isRotation ? transform(row.targets_json) : row.targets_json)
          : (isRotation ? row.targets_json : transform(row.targets_json));
        if (nextTargets !== row.targets_json) updateTargets.run(nextTargets, row.dispatch_id);
      }
    }
    if (hasDispatchTicketCol) {
      const dispatchTicketRows = db.prepare(
        "SELECT dispatch_id, dispatch_ticket FROM social_publish_dispatches WHERE dispatch_ticket IS NOT NULL AND dispatch_ticket != 'expired'",
      ).all() as { dispatch_id: string; dispatch_ticket: string }[];
      const updateDispatchTicket = db.prepare("UPDATE social_publish_dispatches SET dispatch_ticket=? WHERE dispatch_id=?");
      for (const row of dispatchTicketRows) {
        const nextDispatchTicket = !isRotation && row.dispatch_ticket.startsWith(SEALED_PREFIX)
          ? row.dispatch_ticket
          : transform(row.dispatch_ticket);
        if (nextDispatchTicket !== row.dispatch_ticket) {
          updateDispatchTicket.run(nextDispatchTicket, row.dispatch_id);
        }
      }
    }
    if (hasAssetsJsonCol) {
      const assetRows = db.prepare(
        "SELECT dispatch_id, assets_json FROM social_publish_dispatches WHERE assets_json IS NOT NULL",
      ).all() as { dispatch_id: string; assets_json: string }[];
      const updateAssets = db.prepare("UPDATE social_publish_dispatches SET assets_json=? WHERE dispatch_id=?");
      for (const row of assetRows) {
        const nextAssets = row.assets_json.startsWith(SEALED_PREFIX)
          ? (isRotation ? transform(row.assets_json) : row.assets_json)
          : (isRotation ? row.assets_json : transform(row.assets_json));
        if (nextAssets !== row.assets_json) {
          updateAssets.run(nextAssets, row.dispatch_id);
        }
      }
    }
  }
  if (hasTable(db, "social_publish_command_receipts")) {
    const rows = db.prepare(
      "SELECT rowid, response_json FROM social_publish_command_receipts WHERE response_json IS NOT NULL",
    ).all() as { rowid: number; response_json: string }[];
    const updateReceipt = db.prepare("UPDATE social_publish_command_receipts SET response_json=? WHERE rowid=?");
    for (const row of rows) {
      const nextResponse = !isRotation && row.response_json.startsWith(SEALED_PREFIX)
        ? row.response_json
        : transform(row.response_json);
      if (nextResponse !== row.response_json) updateReceipt.run(nextResponse, row.rowid);
    }
  }
  if (hasTable(db, "wechat_mp_connections")) {
    const rows = db.prepare(
      "SELECT owner_id, app_secret_sealed FROM wechat_mp_connections WHERE app_secret_sealed IS NOT NULL",
    ).all() as { owner_id: string; app_secret_sealed: string }[];
    const updateWechat = db.prepare(
      "UPDATE wechat_mp_connections SET app_secret_sealed=? WHERE owner_id=?",
    );
    for (const row of rows) {
      const nextSecret = !isRotation && row.app_secret_sealed.startsWith(SEALED_PREFIX)
        ? row.app_secret_sealed
        : transform(row.app_secret_sealed);
      if (nextSecret !== row.app_secret_sealed) updateWechat.run(nextSecret, row.owner_id);
    }
  }
  if (hasTable(db, "podcast_shows")) {
    const rows = db.prepare(
      "SELECT id, feed_token_sealed FROM podcast_shows WHERE feed_token_sealed IS NOT NULL",
    ).all() as { id: string; feed_token_sealed: string }[];
    const updatePodcastShow = db.prepare(
      "UPDATE podcast_shows SET feed_token_sealed=? WHERE id=?",
    );
    for (const row of rows) {
      const nextSealed = !isRotation && row.feed_token_sealed.startsWith(SEALED_PREFIX)
        ? row.feed_token_sealed
        : transform(row.feed_token_sealed);
      if (nextSealed !== row.feed_token_sealed) updatePodcastShow.run(nextSealed, row.id);
    }
  }
}

function scrub(db: AgentDatabase): void {
  db.exec("VACUUM");
  const [checkpoint] = db.pragma("wal_checkpoint(TRUNCATE)") as { busy: number }[];
  if (checkpoint?.busy !== 0) throw new Error("数据库尚有读取者，请关闭其他进程后完成凭据迁移。");
  db.prepare("UPDATE credential_encryption_state SET needs_scrub=0 WHERE id=1").run();
}

export function configureCredentialCipher(db: AgentDatabase, secret: string | undefined): void {
  const read = db.prepare("SELECT verifier,needs_scrub FROM credential_encryption_state WHERE id=1");
  if (!secret) {
    if (read.get()) throw new Error("此数据库已加密，需要原 FRAME_CREDENTIAL_SECRET。");
    if (!warned) { warned = true; process.emitWarning("本地开发库未设置 FRAME_CREDENTIAL_SECRET，保存的测试凭据将以明文存储。"); }
    db.function("frame_seal", { directOnly: true }, (value: string | null) => value);
    db.function("frame_open", { directOnly: true }, (value: string | null) => value);
    return;
  }
  const cipher = cipherFor(secret);
  const needsScrub = db.transaction(() => {
    const state = read.get() as { verifier: string; needs_scrub: number } | undefined;
    if (state) {
      if (cipher.open(state.verifier) !== sentinel) throw new Error("凭据主密钥校验失败。");
      return state.needs_scrub === 1;
    }
    rewriteKeys(db, cipher.seal);
    db.prepare("INSERT INTO credential_encryption_state(id,verifier,needs_scrub) VALUES (1,?,1)").run(cipher.seal(sentinel));
    return true;
  }).immediate();
  if (needsScrub) scrub(db);
  db.function("frame_seal", { directOnly: true }, (value: string | null) => value === null ? null : cipher.seal(value));
  db.function("frame_open", { directOnly: true }, (value: string | null) => value === null ? null : cipher.open(value));
}

export function rotateCredentialSecret(db: AgentDatabase, current: string, next: string): void {
  const from = cipherFor(current), to = cipherFor(next);
  db.transaction(() => {
    const row = db.prepare("SELECT verifier FROM credential_encryption_state WHERE id=1").pluck().get() as string | undefined;
    if (!row || from.open(row) !== sentinel) throw new Error("旧凭据主密钥校验失败。");
    rewriteKeys(db, value => to.seal(from.open(value)), { isRotation: true });
    db.prepare("UPDATE credential_encryption_state SET verifier=?,needs_scrub=1 WHERE id=1").run(to.seal(sentinel));
  }).exclusive();
  configureCredentialCipher(db, next);
}
