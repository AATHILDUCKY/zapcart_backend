import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request, Response } from 'express';
import { OptionalJwtGuard } from '../common/guards/optional-jwt.guard';
import { Public } from '../common/decorators/public.decorator';
import { AuthUser } from '../common/interfaces/auth-user.interface';
import { CartService } from './cart.service';
import { AddCartItemDto, ApplyCouponDto, UpdateCartItemDto } from './dto/cart.dto';

type CartRequest = Request & { user?: AuthUser };
interface CartResult {
  cart: unknown;
  cartToken?: string;
}

@Controller('cart')
@Public()
@UseGuards(OptionalJwtGuard)
export class CartController {
  constructor(
    private readonly cartService: CartService,
    private readonly config: ConfigService,
  ) {}

  /** Mobile/API clients may send the guest cart token as a header instead of a cookie. */
  private sessionToken(req: CartRequest): string | undefined {
    const headerToken = req.headers['x-cart-token'];
    if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
    return req.cookies?.cart_token;
  }

  private respond(result: CartResult, req: CartRequest, res: Response) {
    if (result.cartToken) {
      const secure = String(this.config.get('FRONTEND_URL') || '').startsWith('https://');
      res.cookie('cart_token', result.cartToken, {
        httpOnly: true,
        secure,
        sameSite: 'lax',
        path: '/',
        maxAge: 30 * 86_400_000,
      });
      res.setHeader('X-Cart-Token', result.cartToken);
    }
    return result.cart;
  }

  @Get()
  async getCart(@Req() req: CartRequest, @Res({ passthrough: true }) res: Response) {
    const result = await this.cartService.getCart({
      userId: req.user?.id,
      sessionToken: this.sessionToken(req),
    });
    return this.respond(result, req, res);
  }

  @Post('items')
  async addItem(
    @Body() dto: AddCartItemDto,
    @Req() req: CartRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.cartService.addItem(req.user?.id, this.sessionToken(req), dto);
    return this.respond(result, req, res);
  }

  @Patch('items/:id')
  async updateItem(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() dto: UpdateCartItemDto,
    @Req() req: CartRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.cartService.updateItem(req.user?.id, this.sessionToken(req), id, dto);
    return this.respond(result, req, res);
  }

  @Delete('items/:id')
  async removeItem(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Req() req: CartRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.cartService.removeItem(req.user?.id, this.sessionToken(req), id);
    return this.respond(result, req, res);
  }

  @Post('coupon')
  async applyCoupon(
    @Body() dto: ApplyCouponDto,
    @Req() req: CartRequest,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.cartService.applyCoupon(req.user?.id, this.sessionToken(req), dto);
    return this.respond(result, req, res);
  }

  @Delete('coupon')
  async removeCoupon(@Req() req: CartRequest, @Res({ passthrough: true }) res: Response) {
    const result = await this.cartService.removeCoupon(req.user?.id, this.sessionToken(req));
    return this.respond(result, req, res);
  }

  @HttpCode(HttpStatus.OK)
  @Post('merge')
  async merge(@Req() req: CartRequest, @Res({ passthrough: true }) res: Response) {
    if (!req.user) throw new UnauthorizedException('Please sign in to continue.');
    const result = await this.cartService.mergeGuestCart(req.user.id, this.sessionToken(req));
    return this.respond(result, req, res);
  }
}
