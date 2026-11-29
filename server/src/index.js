// 正式站：這支 Worker 只用來放房間（Durable Object），沒有對外網址；網站和 /api 由 Pages 負責。
export { QuizRoom } from './room.js';

export default {
  async fetch() {
    return new Response('not found', { status: 404 });
  }
};
