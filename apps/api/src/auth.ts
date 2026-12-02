import { Body, CanActivate, Controller, ExecutionContext, ForbiddenException, Get, HttpException, HttpStatus, Injectable, Module, Post, Req, Res, SetMetadata, UnauthorizedException, createParamDecorator } from '@nestjs/common';
import { APP_GUARD, Reflector } from '@nestjs/core';
import type { Request, Response } from 'express';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import * as argon2 from 'argon2';
import { Database } from './database';
import { AppConfig } from './config';
import { LoginDto } from './dto';

export interface Viewer { ownerId: string | null; email?: string; csrfToken?: string; tokenHash?: string }
export interface AuthRequest extends Request { viewer: Viewer }
export const Public = () => SetMetadata('public', true);
// Only controllers which verify their own setup or job token may bypass database-backed sessions.
export const ControlAccess = () => SetMetadata('control-access', true);
export const Identity = createParamDecorator((_: unknown, ctx: ExecutionContext): Viewer => ctx.switchToHttp().getRequest<AuthRequest>().viewer);
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const equal = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const DAY_MS = 86_400_000;
const PERMANENT_COOKIE_MAX_AGE = 400 * DAY_MS;

@Injectable()
export class AuthService {
  private readonly attempts = new Map<string, { hits: number; until: number }>();
  constructor(private readonly db: Database, private readonly config: AppConfig) {}

  private countAttempt(request: Request) {
    const now = Date.now();
    for (const [key, value] of this.attempts) if (value.until <= now) this.attempts.delete(key);
    const key = request.ip || 'unknown';
    const attempt = this.attempts.get(key) || { hits: 0, until: now + this.config.loginWindowMs };
    attempt.hits++;
    this.attempts.set(key, attempt);
    if (attempt.hits > this.config.loginLimit) throw new HttpException('登录尝试过多，请稍后重试', HttpStatus.TOO_MANY_REQUESTS);
  }

  async reauthenticate(ownerId: string, password: string, request: Request) {
    this.origin(request);
    this.countAttempt(request);
    const user = await this.db.user.findUnique({ where: { id: ownerId }, select: { passwordHash: true } });
    if (!user) throw new UnauthorizedException('登录状态已失效，请重新登录');
    if (!await argon2.verify(user.passwordHash, password)) throw new ForbiddenException({
      statusCode: HttpStatus.FORBIDDEN, code: 'REAUTHENTICATION_FAILED', message: '当前 Linkora 密码不正确，请重新输入',
    });
  }

  origin(request: Request) {
    if (!this.config.allowedOrigins.some(url => url.origin === request.get('origin'))) throw new ForbiddenException('请求来源不允许');
  }

  async resolve(request: Request, response?: Response): Promise<Viewer> {
    if (this.db.restoring) throw new HttpException('数据库正在恢复，请稍后刷新', HttpStatus.SERVICE_UNAVAILABLE);
    const token: unknown = request.cookies?.[this.config.cookieName];
    if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) return { ownerId: null };
    const tokenHash = hash(token);
    const session = await this.db.session.findUnique({ where: { tokenHash }, include: { user: { select: { id: true, email: true } } } });
    if (!session || (session.expiresAt && session.expiresAt.getTime() <= Date.now())) return { ownerId: null };
    if (!session.expiresAt) response?.cookie(this.config.cookieName, token, { ...this.config.cookieOptionsFor(request), maxAge: PERMANENT_COOKIE_MAX_AGE });
    return { ownerId: session.userId, email: session.user.email, csrfToken: session.csrfToken, tokenHash };
  }

  async login(dto: LoginDto, request: Request, response: Response) {
    this.origin(request);
    const now = Date.now();
    this.countAttempt(request);
    const user = await this.db.user.findUnique({ where: { email: dto.email } });
    if (!user || !await argon2.verify(user.passwordHash, dto.password)) throw new UnauthorizedException('账号或密码错误');
    const token = randomBytes(32).toString('hex');
    const csrfToken = randomBytes(32).toString('hex');
    const sessionDays = dto.sessionDays === null ? null : dto.sessionDays ?? this.config.sessionDays;
    const duration = sessionDays === null ? PERMANENT_COOKIE_MAX_AGE : sessionDays * DAY_MS;
    await this.db.session.create({ data: { tokenHash: hash(token), csrfToken, userId: user.id, expiresAt: sessionDays === null ? null : new Date(now + duration) } });
    response.cookie(this.config.cookieName, token, { ...this.config.cookieOptionsFor(request), maxAge: duration });
    return { authenticated: true, owner: { id: user.id, email: user.email }, csrfToken };
  }

  async logout(viewer: Viewer, request: Request, response: Response) {
    if (viewer.tokenHash) await this.db.session.deleteMany({ where: { tokenHash: viewer.tokenHash } });
    response.clearCookie(this.config.cookieName, this.config.cookieOptionsFor(request));
    return { authenticated: false };
  }
}

@Injectable()
class AuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector, private readonly auth: AuthService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    const response = context.switchToHttp().getResponse<Response>();
    if (this.reflector.getAllAndOverride<boolean>('control-access', [context.getHandler(), context.getClass()])) return true;
    request.viewer = await this.auth.resolve(request, response);
    if (this.reflector.getAllAndOverride<boolean>('public', [context.getHandler(), context.getClass()])) return true;
    if (!request.viewer.ownerId) throw new UnauthorizedException('请先登录');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      this.auth.origin(request);
      const token = request.get('x-csrf-token');
      if (!token || !equal(token, request.viewer.csrfToken || '')) throw new ForbiddenException('CSRF 校验失败，请刷新后重试');
    }
    return true;
  }
}

@Controller('auth')
class AuthController {
  constructor(private readonly auth: AuthService, private readonly config: AppConfig) {}
  @Public() @Get('me') me(@Identity() viewer: Viewer) {
    return viewer.ownerId ? { authenticated: true, owner: { id: viewer.ownerId, email: viewer.email }, csrfToken: viewer.csrfToken, defaultSessionDays: this.config.sessionDays }
      : { authenticated: false, defaultSessionDays: this.config.sessionDays };
  }
  @Public() @Post('login') login(@Body() dto: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) { return this.auth.login(dto, req, res); }
  @Post('logout') logout(@Identity() viewer: Viewer, @Req() req: Request, @Res({ passthrough: true }) res: Response) { return this.auth.logout(viewer, req, res); }
}

@Module({ controllers: [AuthController], providers: [AppConfig, AuthService, { provide: APP_GUARD, useClass: AuthGuard }], exports: [AppConfig, AuthService] })
export class AuthModule {}
