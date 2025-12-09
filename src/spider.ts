import { publicEncrypt, constants } from 'node:crypto';
import * as cheerio from 'cheerio';
import { CookieJar } from 'tough-cookie';

// --- 类型定义区域 ---
// 定义课程的数据结构，方便代码提示
interface Course {
    day: number;      // 星期几 (1-7)
    section: string;  // 第几节 (如 "1-2节")
    name?: string;    // 课程名称
    location?: string;// 上课地点
    time?: string;    // 上课周次
    teacher?: string; // 老师名字
    [key: string]: any;
}

// 定义保存到 Session 的状态
interface SpiderState {
    cookies: any; // 保存 CookieJar 的数据 (JSON格式)
    execution: string | null; // 登录页面的隐藏参数
}

// 定义接口返回给前端的数据格式
interface ApiResult {
    status: 'success' | 'error';
    msg?: string;
    token?: string;    // 会话 Token
    captcha?: string;  // 验证码 Base64
    week?: string;     // 当前周次
    data?: Course[];   // 课表数据
}

// --- 核心类：FetchSession ---
// 这个类相当于一个“浏览器”，负责发送请求并自动管理 Cookie
class FetchSession {
    public jar: CookieJar; // 饼干盒，用来存放各个网站的 Cookie
    private defaultHeaders: Record<string, string>; // 默认的请求头

    constructor() {
        this.jar = new CookieJar();
        // 伪装成 Chrome 浏览器，防止被服务器拦截
        this.defaultHeaders = {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0.0.0 Safari/537.36",
            "Connection": "keep-alive"
        };
    }

    /**
     * 更新 Cookie：把服务器返回的 Set-Cookie 存入饼干盒
     */
    private async _updateCookies(url: string, headers: Headers) {
        let cookies: string[] = [];
        
        // Bun 提供的原生 API，能正确获取多个 Set-Cookie
        // @ts-ignore
        if (typeof headers.getSetCookie === 'function') {
            // @ts-ignore
            cookies = headers.getSetCookie();
        } else {
            const raw = headers.get('set-cookie');
            if (raw) cookies = [raw]; 
        }

        // 把每一个 Cookie 存进去，tough-cookie 会自动判断域名和路径
        for (const cookieStr of cookies) {
            try {
                this.jar.setCookieSync(cookieStr, url);
            } catch (e) {
                // 忽略无效的 cookie
            }
        }
    }

    /**
     * 发送请求 (核心方法)
     */
    async request(url: string, options: RequestInit = {}): Promise<Response> {
        const headers = new Headers(this.defaultHeaders);
        
        // 1. 如果有自定义 Header，合并进去
        if (options.headers) {
            new Headers(options.headers).forEach((value, key) => {
                headers.set(key, value);
            });
        }

        // 2. 从饼干盒里取出属于当前 URL 的 Cookie，放入请求头
        // 这一步解决了 CAS 和 教务系统 Cookie 冲突的问题
        const cookieStr = this.jar.getCookieStringSync(url);
        if (cookieStr) {
            headers.set('Cookie', cookieStr);
        }

        const fetchOptions: RequestInit = {
            ...options,
            headers,
            // 关键：设置为手动处理重定向。
            // 因为我们需要在跳转的中间过程中保存 Cookie，自动跳转会丢失这些步骤。
            redirect: 'manual' 
        };

        const res = await fetch(url, fetchOptions);
        
        // 3. 把服务器发回来的新 Cookie 存起来
        await this._updateCookies(url, res.headers);
        
        return res;
    }

    /**
     * 自动跟随跳转 (模拟浏览器的行为)
     * CAS 登录成功后会连续跳转几次，这个方法负责一直跟下去，直到页面稳定。
     */
    async requestFollow(url: string, options: RequestInit = {}, maxRedirects = 10): Promise<Response> {
        let currentUrl = url;
        let response = await this.request(currentUrl, options);
        let count = 0;

        // 如果状态码是 301/302/303/307，说明服务器让你跳转
        while ([301, 302, 303, 307].includes(response.status) && count < maxRedirects) {
            const location = response.headers.get('location');
            if (!location) break;

            // 计算新的 URL (处理相对路径)
            const nextUrl = new URL(location, currentUrl).toString();
            console.log(`[Redirect] 跟随跳转: ${nextUrl}`);
            
            // 发起新的请求 (通常跳转后都是 GET 请求)
            response = await this.request(nextUrl, {
                method: 'GET',
            });
            count++;
            currentUrl = nextUrl;
        }
        return response;
    }
}

// --- 业务类：HuasSpider ---
// 这里包含具体的学校登录和抓取逻辑
export class HuasSpider {
    private session: FetchSession;
    private execution: string | null = null; // 登录页面需要的隐藏参数
    
    // 学校系统的各种 URL 配置
    private readonly urls = {
        login: "https://cas.huas.edu.cn/cas/login",
        pubkey: "https://cas.huas.edu.cn/cas/jwt/publicKey",
        captcha: "https://cas.huas.edu.cn/cas/captcha.jpg",
        service: "https://xyjw.huas.edu.cn/sso.jsp?targetUrl=base64aHR0cHM6Ly94eWp3Lmh1YXMuZWR1LmNuL2luZGV4LmpzcA==",
        kb: "https://xyjw.huas.edu.cn/jsxsd/framework/main_index_loadkb.jsp",
        index: "https://xyjw.huas.edu.cn/index.jsp"
    };

    constructor() {
        this.session = new FetchSession();
    }

    /**
     * 导出当前状态 (用于存到服务器内存，防止请求结束后丢失)
     */
    exportState(): SpiderState {
        return {
            cookies: this.session.jar.toJSON(), // 把饼干盒序列化成 JSON
            execution: this.execution
        };
    }

    /**
     * 恢复状态 (当用户发来请求时，从内存恢复之前的会话)
     */
    importState(state: SpiderState) {
        this.execution = state.execution;
        this.session.jar = CookieJar.fromJSON(state.cookies); // 恢复饼干盒
    }

    /**
     * RSA 加密密码
     * 学校为了安全，登录不传输明文密码，而是用公钥加密后的乱码
     */
    private encryptPassword(password: string, publicKeyPem: string): string | null {
        try {
            const buffer = Buffer.from(password, 'utf-8');
            const encrypted = publicEncrypt({
                key: publicKeyPem,
                padding: constants.RSA_PKCS1_PADDING, // 必须指定填充模式
            }, buffer);
            // 加上前缀 __RSA__ 是这个学校系统的特殊要求
            return `__RSA__${encrypted.toString('base64')}`;
        } catch (e) {
            console.error('密码加密失败:', e);
            return null;
        }
    }

    /**
     * 第一步：获取验证码和 execution 参数
     */
    async fetchCaptcha(): Promise<ApiResult> {
        try {
            // 1. 访问登录页，解析 execution (这是一个防 CSRF 的随机字符串)
            const loginUrl = `${this.urls.login}?service=${encodeURIComponent(this.urls.service)}`;
            const res1 = await this.session.request(loginUrl);
            const html = await res1.text();
            
            const $ = cheerio.load(html);
            this.execution = $('input[name="execution"]').val() as string || null;

            if (!this.execution) return { status: 'error', msg: "无法解析页面，可能学校系统挂了" };

            // 2. 下载验证码图片
            const captchaUrl = `${this.urls.captcha}?r=${Date.now()}`;
            const resImg = await this.session.request(captchaUrl);
            const arrayBuffer = await resImg.arrayBuffer();
            // 转成 Base64 给前端显示
            const b64 = Buffer.from(arrayBuffer).toString('base64');

            return { status: "success", captcha: b64 };
        } catch (e) {
            console.error(e);
            return { status: "error", msg: "网络请求失败" };
        }
    }

    /**
     * 第二步：提交登录
     */
    async login(username: string, password: string, captcha: string): Promise<ApiResult> {
        // 1. 获取加密用的公钥
        let pubKey = '';
        try {
            const resKey = await this.session.request(this.urls.pubkey);
            pubKey = resKey.ok ? await resKey.text() : '';
        } catch (e) { return { status: 'error', msg: "无法连接到学校公钥接口" }; }

        if (!pubKey) return { status: 'error', msg: "获取公钥失败" };

        // 2. 加密密码
        const encryptedPw = this.encryptPassword(password, pubKey);
        if (!encryptedPw) return { status: 'error', msg: "密码加密出错" };

        // 3. 构造表单数据
        const params = new URLSearchParams();
        params.append('username', username);
        params.append('password', encryptedPw);
        params.append('currentMenu', '1');
        params.append('execution', this.execution || '');
        params.append('_eventId', 'submit');
        params.append('geolocation', '');
        params.append('submit1', 'Login1');
        params.append('captcha', captcha);

        try {
            const loginUrl = `${this.urls.login}?service=${encodeURIComponent(this.urls.service)}`;
            
            // 发送登录请求 (POST)
            const res = await this.session.request(loginUrl, {
                method: 'POST',
                body: params
            });

            const location = res.headers.get('location');
            
            // 4. 判断结果
            // 如果状态码是 302 并且跳转地址里有 "ticket="，说明登录成功了！
            if (res.status === 302 && location && location.includes('ticket=')) {
                console.log(`[Login] 验证成功，正在换取 Ticket: ${location}`);
                
                // 5. 关键：跟随跳转，完成 SSO 认证流程
                // 这一步如果不做，教务系统的 Cookie 就没法生成
                await this.session.requestFollow(location); 
                
                // 6. 最后访问一下主页，确保会话完全激活
                await this.session.request(this.urls.index);
                
                return { status: 'success' };
            }

            return { status: 'error', msg: "登录失败：请检查验证码或密码" };
        } catch (e) {
            console.error(e);
            return { status: 'error', msg: "登录请求中断" };
        }
    }

    /**
     * 第三步：获取课表
     */
    async getSchedule(): Promise<ApiResult> {
        // 获取今天的日期，格式 YYYY-MM-DD
        const date = new Date().toISOString().split('T')[0] || '';
        
        // 构造查询参数
        const params = new URLSearchParams();
        params.append('rq', date);
        params.append('sjmsValue', '94CA0081978330A1E05320001AAC856E'); // 这个值通常是固定的

        try {
            const res = await this.session.request(this.urls.kb, {
                method: 'POST',
                headers: { 
                    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
                    'Referer': 'https://xyjw.huas.edu.cn/jsxsd/framework/xsMain_new.jsp?t1=1'
                },
                body: params
            });

            const html = await res.text();
            
            // 如果页面里包含“登录”字样，说明 Cookie 过期了
            if (html.includes('登录')) {
                return { status: 'error', msg: "会话已过期" };
            }

            // 开始解析 HTML
            return this._parseSchedule(html);
        } catch (e) {
            console.error('课表获取异常:', e);
            return { status: 'error', msg: "获取课表时发生网络错误" };
        }
    }

    /**
     * 解析 HTML 里的课表数据
     */
    private _parseSchedule(html: string): ApiResult {
        const $ = cheerio.load(html); // 使用 cheerio 加载 HTML，用法和 jQuery 一样
        let weekInfo = "当前周";

        // 尝试从 script 标签里提取当前周次信息
        $('script').each((_, el) => {
            const txt = $(el).html() || '';
            const match = txt.match(/li_showWeek.*?>(.*?)<|li_showWeek.*?'(.*?)'/);
            if (match) weekInfo = match[1] || match[2] || weekInfo;
        });

        const courses: Course[] = [];
        // 建立中文表头到字段名的映射
        const fieldMap: Record<string, string> = { 
            "课程名称": "name", "上课地点": "location", "上课时间": "time", "教师": "teacher" 
        };

        // 遍历表格的每一行 (tbody 下的 tr)
        $('table.kb_table tbody tr').each((i, row) => {
            const cells = $(row).find('td');
            if (cells.length === 0) return;
            
            // 第一列通常是节次，如 "1 第一节"
            const sectionText = $(cells[0]).text().trim();
            const section = sectionText.split(' ')[0] || sectionText;

            // 遍历周一到周日 (索引 1 到 7)
            for (let day = 1; day <= 7; day++) {
                const cell = cells[day];
                // 查找单元格里的课程块
                const items = $(cell).find('div.kb_content, p[title], div[title]');
                
                items.each((_, item) => {
                    const title = $(item).attr('title') || '';
                    if (!title) return;

                    const course: Course = { day, section };
                    
                    // 解析 title 属性里的文本，格式通常是 "课程名称：xxx<br/>教师：xxx"
                    title.split(/<br\s*\/?>|\n/i).forEach(part => {
                        const idx = part.indexOf('：');
                        if (idx > -1) {
                            const k = part.substring(0, idx).trim();
                            const v = part.substring(idx + 1).trim();
                            if (fieldMap[k]) course[fieldMap[k]] = v;
                        }
                    });

                    // 只有解析出课程名的才算有效数据
                    if (course.name) courses.push(course);
                });
            }
        });
        
        console.log(`[Schedule] 抓取成功，共找到 ${courses.length} 节课`);
        return { status: "success", week: weekInfo, data: courses };
    }
}