// 本機測試用：一支 Worker 同時提供網站（../public）、/api 和房間。正式站不用這支（見 ../wrangler.dev.toml）。
import { handleApi } from './router.js';
export { PartyRoom } from './party.js';
export { QuizRoom } from './room.js';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env);
    return env.ASSETS.fetch(request);
  }
};