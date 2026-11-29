// 正式站：這支 Worker 只用來放房間（Durable Object），沒有對外網址；網站和 /api 由 Pages 負責。
// PartyRoom＝第二版（派對版）；QuizRoom＝第一版，保留到換網址之後（舊類別刪掉要另加 migration）。
export { PartyRoom } from './party.js';
export { QuizRoom } from './room.js';

export default {
  async fetch() {
    return new Response('not found', { status: 404 });
  }
};