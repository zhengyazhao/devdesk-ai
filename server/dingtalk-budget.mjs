import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from './store.mjs';

export const beijingDay = ms => new Date(ms + 8 * 3600000).toISOString().slice(0, 10);
export const dailyLimit = dt => dt?.syncMode !== 'manual' && Number.isSafeInteger(dt?.dailyLimit)
  && dt.dailyLimit > 0 && dt.dailyLimit <= 10000 ? dt.dailyLimit : 50;

function category(url) {
  const name = new URL(url).pathname;
  if (name.endsWith('/instanceIds/query')) return 'list';
  if (name.endsWith('/processInstances')) return 'detail';
  if (name.includes('/oauth2/')) return 'auth';
  if (name.includes('/gateway/')) return 'stream';
  return 'contact';
}

function total(counts) {
  return Object.values(counts).reduce((a,b) => a + b, 0);
}

// Shared across accounts and mode changes. Reserve synchronously before dispatch,
// including failed calls. Never store URLs, identifiers, request bodies or tokens.
export class RequestBudget {
  constructor(dir, config, now = Date.now) {
    this.dir = dir;
    this.config = config;
    this.now = now;
    this.days = {};
  }

  read(day) {
    if (!this.dir) return this.days;
    const file = path.join(this.dir, 'dingtalk-' + day.slice(0,7) + '.json');
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
    if (data?.version !== 1 || !data.days || Array.isArray(data.days) || typeof data.days !== 'object'
        || Object.entries(data.days).some(([key,row]) => !/^\d{4}-\d{2}-\d{2}$/.test(key)
          || !row || typeof row !== 'object' || Array.isArray(row)
          || Object.values(row).some(n => !Number.isSafeInteger(n) || n < 0))) throw new Error('invalid ledger');
    return data.days;
  }

  status() {
    const day = beijingDay(this.now());
    const limit = dailyLimit(this.config());
    try {
      const days = this.read(day);
      const counts = days[day] || {};
      const used = total(counts);
      const month = Object.entries(days).filter(([k]) => k.startsWith(day.slice(0,7)))
        .reduce((sum,[,row]) => sum + total(row), 0);
      return {day, used, limit, remaining: Math.max(0, limit-used), month, counts};
    } catch {
      return {day, limit, remaining:0, error:'本机用量记录不可读，已暂停钉钉请求'};
    }
  }

  reserve(url) {
    const day = beijingDay(this.now());
    const lock = this.dir && path.join(this.dir, 'dingtalk-' + day + '.lock');
    let locked = false;
    try {
      if (lock) {
        fs.mkdirSync(lock, { mode:0o700 });
        locked = true;
      }
      const days = this.read(day);
      const row = days[day] ||= {};
      if (total(row) >= dailyLimit(this.config())) {
        throw Object.assign(new Error('今日钉钉 API 额度已用完，北京时间零点恢复。'), {statusCode:429});
      }
      const key = category(url);
      row[key] = (row[key] || 0) + 1;
      if (this.dir) atomicWriteJson(path.join(this.dir, 'dingtalk-' + day.slice(0,7) + '.json'), {version:1, days});
    } catch (err) {
      if (err.statusCode === 429) throw err;
      throw Object.assign(new Error('本机用量记录忙或不可写，已阻止钉钉请求。'), {statusCode:503});
    } finally {
      if (locked) fs.rmdirSync(lock);
    }
  }
}
