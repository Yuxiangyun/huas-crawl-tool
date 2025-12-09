import { Hono } from 'hono';
import { serveStatic } from 'hono/bun'; 
import { setCookie, getCookie, deleteCookie } from 'hono/cookie';
import { HuasSpider } from './spider';

// 允许连接证书有问题的学校网站 (忽略 SSL 错误)
process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const app = new Hono();

// --- 内存 Session 存储 ---
// 用一个 Map 来存用户的 Token 和 SpiderState
// key: 前端的 Token (UUID)
// value: 爬虫的状态 (包含 Cookies 和 execution)
const sessionStore = new Map<string, any>();

// 1. 静态文件服务
// 让 http://localhost:3000/ 可以访问到 public/index.html
app.use('/*', serveStatic({ root: './public' }));

// 2. 获取验证码接口
// GET /api/captcha
app.get('/api/captcha', async (c) => {
    const spider = new HuasSpider();
    const result = await spider.fetchCaptcha();
    
    if (result.status === 'success') {
        // 生成一个随机 Token，代表这个用户
        const token = crypto.randomUUID();
        // 把爬虫当前的状态(拿到了execution)存起来
        sessionStore.set(token, spider.exportState());
        // 把 Token 给前端，前端下次请求要带上
        result.token = token;
    }
    return c.json(result);
});

// 3. 登录并获取课表接口
// POST /api/get-schedule
app.post('/api/get-schedule', async (c) => {
    const body = await c.req.json();
    const { username, password, captcha, token } = body;

    // 检查 Token 是否有效
    const state = sessionStore.get(token);
    if (!state) return c.json({ status: 'error', msg: '验证码已过期，请刷新' });

    // 恢复爬虫状态
    const spider = new HuasSpider();
    spider.importState(state);

    // 执行登录
    const loginResult = await spider.login(username, password, captcha);

    if (loginResult.status === 'success') {
        // 登录成功了！更新 Session 中的状态 (因为 Cookie 变了)
        sessionStore.set(token, spider.exportState());

        // 顺便直接把课表抓下来返回给前端
        const schedule = await spider.getSchedule();

        // 给浏览器设置 HttpOnly Cookie，方便下次刷新页面直接登录
        setCookie(c, 'sessionToken', token, {
            httpOnly: true,       // 禁止前端 JS 读取，防止 XSS 攻击
            path: '/',            // 全局有效
            maxAge: 30 * 60,      // 30分钟后过期
            sameSite: 'Lax'       // 防止 CSRF 攻击
        });

        return c.json(schedule);
    } else {
        return c.json(loginResult);
    }
});

// 4. 刷新课表接口 (利用 Cookie 自动登录)
// GET /api/schedule
app.get('/api/schedule', async (c) => {
    // 从浏览器 Cookie 获取 Token
    const token = getCookie(c, 'sessionToken');
    const state = sessionStore.get(token || '');
    
    if (!token || !state) {
        return c.json({ status: 'error', msg: '未登录' }, 401);
    }

    // 恢复状态并抓取
    const spider = new HuasSpider();
    spider.importState(state);
    const result = await spider.getSchedule();
    
    // 如果成功，刷新 Session 有效期
    if (result.status === 'success') {
        sessionStore.set(token, spider.exportState());
    }

    return c.json(result);
});

// 5. 退出登录接口
// POST /api/logout
app.post('/api/logout', async (c) => {
    const token = getCookie(c, 'sessionToken');
    if (token) sessionStore.delete(token); // 删除服务器内存数据
    deleteCookie(c, 'sessionToken');       // 删除浏览器 Cookie
    return c.json({ status: 'success' });
});

// 启动服务器
const port = process.env.PORT || 3000;
console.log(`🚀 Bun Server 已启动: http://localhost:${port}`);

export default {
    port,
    fetch: app.fetch,
};