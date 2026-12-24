import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Queue } from 'bullmq';
import nodemailer, { Transporter } from 'nodemailer';
import { escapeHtml } from '../common/utils/helpers';

export interface MailPayload {
  to: string;
  subject: string;
  html: string;
  text?: string;
  replyTo?: string;
}

export interface OrderEmailItem {
  name: string;
  variantName?: string | null;
  quantity: number;
  unitPrice: number;
  totalPrice: number;
}

export interface OrderEmailData {
  orderNumber: string;
  subtotal: number;
  discountAmount: number;
  shippingAmount: number;
  taxAmount: number;
  totalAmount: number;
  paymentMethod: string;
  shippingAddress: {
    [key: string]: string | null | undefined;
    fullName?: string;
    line1?: string;
    line2?: string | null;
    city?: string;
    state?: string | null;
    postalCode?: string;
    country?: string;
    phone?: string;
  };
  items: OrderEmailItem[];
}

export interface LowStockItem {
  name: string;
  sku: string;
  variantName?: string | null;
  quantity: number;
  threshold: number;
}

const money = (value: number) => `Rs ${Number(value).toFixed(2)}`;

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: Transporter | null = null;

  constructor(
    private readonly config: ConfigService,
    @InjectQueue('mail') private readonly mailQueue: Queue,
  ) {}

  get fromAddress(): string {
    return this.config.get<string>('MAIL_FROM') || 'Zapcart Store <no-reply@zapcart.local>';
  }

  isConfigured(): boolean {
    const host = this.config.get<string>('SMTP_HOST');
    const user = this.config.get<string>('SMTP_USER');
    return Boolean(host && user);
  }

  private getTransporter(): Transporter {
    if (this.transporter) return this.transporter;
    const port = Number(this.config.get('SMTP_PORT') || 587);
    const secure =
      String(this.config.get('SMTP_SECURE') || 'false').toLowerCase() === 'true' || port === 465;
    const user = this.config.get<string>('SMTP_USER');
    const pass = this.config.get<string>('SMTP_PASS');

    this.transporter = nodemailer.createTransport({
      host: this.config.get<string>('SMTP_HOST'),
      port,
      secure,
      auth: user ? { user, pass: pass || '' } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 20_000,
      tls: { rejectUnauthorized: String(this.config.get('SMTP_TLS_REJECT_UNAUTHORIZED') ?? 'true') !== 'false' },
    });
    return this.transporter;
  }

  async verify(): Promise<boolean> {
    await this.getTransporter().verify();
    return true;
  }

  async sendNow(payload: MailPayload) {
    const info = await this.getTransporter().sendMail({
      from: this.fromAddress,
      to: payload.to,
      subject: payload.subject,
      html: payload.html,
      text: payload.text,
      replyTo: payload.replyTo,
    });
    this.logger.log(`Email sent to ${payload.to}: ${info.messageId}`);
    return info;
  }

  /**
   * Adds an email to the BullMQ queue. If Redis/queue is unavailable the email is
   * attempted directly so a queue outage never silently drops transactional mail.
   */
  async enqueue(payload: MailPayload): Promise<void> {
    try {
      await this.mailQueue.add('send-email', payload, {
        attempts: 3,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: 100,
        removeOnFail: 200,
      });
    } catch (error) {
      this.logger.warn(
        `Mail queue unavailable (${(error as Error).message}); sending directly instead.`,
      );
      this.sendNow(payload).catch((err) => this.logger.error(`Direct email failed: ${err.message}`));
    }
  }

  private layout(title: string, body: string): string {
    return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtml(title)}</title></head>
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#0f172a;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:24px 0;">
      <tr><td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;">
          <tr><td style="background:#0f172a;padding:24px 32px;">
            <span style="color:#ffffff;font-size:22px;font-weight:800;letter-spacing:-0.5px;">Volt<span style="color:#38bdf8;">Nest</span></span>
            <span style="color:#94a3b8;font-size:12px;float:right;padding-top:8px;">Electronics accessories</span>
          </td></tr>
          <tr><td style="padding:32px;">
            <h1 style="margin:0 0 16px;font-size:22px;line-height:1.3;color:#0f172a;">${escapeHtml(title)}</h1>
            ${body}
          </td></tr>
          <tr><td style="padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;line-height:1.6;">
            You are receiving this email because of activity on Zapcart. If you did not request it, you can safely ignore this message.
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
  }

  async sendTest(to: string, subject = 'Zapcart SMTP test', message?: string) {
    const html = this.layout(
      'SMTP configuration works',
      `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">This is a test email sent from your Zapcart admin dashboard. Your SMTP settings are working correctly.</p>
       ${message ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(message)}</p>` : ''}
       <p style="margin:24px 0 0;font-size:12px;color:#94a3b8;">Sent at ${escapeHtml(new Date().toISOString())}</p>`,
    );
    return this.sendNow({ to, subject, html, text: 'Zapcart SMTP test: your SMTP configuration works.' });
  }

  async sendWelcome(to: string, name: string): Promise<void> {
    const html = this.layout(
      `Welcome to Zapcart, ${name}!`,
      `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">Your account is ready. Explore chargers, audio gear, keyboards and smart accessories built for everyday performance.</p>
       <p style="margin:24px 0 0;"><a href="${escapeHtml(this.config.get('FRONTEND_URL') || 'http://localhost:3000')}/products" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">Start shopping</a></p>`,
    );
    await this.enqueue({ to, subject: 'Welcome to Zapcart', html, text: `Welcome to Zapcart, ${name}!` });
  }

  async sendOrderConfirmation(to: string, name: string, order: OrderEmailData): Promise<void> {
    const rows = order.items
      .map(
        (item) => `<tr>
          <td style="padding:10px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;">${escapeHtml(item.name)}${item.variantName ? `<br /><span style="color:#64748b;font-size:12px;">${escapeHtml(item.variantName)}</span>` : ''}</td>
          <td style="padding:10px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:#334155;text-align:center;">${item.quantity}</td>
          <td style="padding:10px 0;border-bottom:1px solid #e2e8f0;font-size:14px;color:#0f172a;text-align:right;">${money(item.totalPrice)}</td>
        </tr>`,
      )
      .join('');
    const addr = order.shippingAddress;
    const addressLine = [addr.line1, addr.line2, `${addr.city || ''}${addr.state ? `, ${addr.state}` : ''} ${addr.postalCode || ''}`, addr.country]
      .filter(Boolean)
      .map(escapeHtml)
      .join('<br />');
    const body = `
      <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#334155;">Hi ${escapeHtml(name)}, thanks for your order! We have received order <strong>${escapeHtml(order.orderNumber)}</strong> and will notify you when it ships.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:16px 0;">
        <tr><th align="left" style="font-size:12px;color:#64748b;padding-bottom:6px;">ITEM</th><th align="center" style="font-size:12px;color:#64748b;padding-bottom:6px;">QTY</th><th align="right" style="font-size:12px;color:#64748b;padding-bottom:6px;">TOTAL</th></tr>
        ${rows}
        <tr><td colspan="2" style="padding:10px 0 2px;font-size:14px;color:#64748b;">Subtotal</td><td style="padding:10px 0 2px;font-size:14px;text-align:right;color:#0f172a;">${money(order.subtotal)}</td></tr>
        ${order.discountAmount > 0 ? `<tr><td colspan="2" style="padding:2px 0;font-size:14px;color:#64748b;">Discount</td><td style="padding:2px 0;font-size:14px;text-align:right;color:#16a34a;">-${money(order.discountAmount)}</td></tr>` : ''}
        <tr><td colspan="2" style="padding:2px 0;font-size:14px;color:#64748b;">Shipping</td><td style="padding:2px 0;font-size:14px;text-align:right;color:#0f172a;">${order.shippingAmount > 0 ? money(order.shippingAmount) : 'Free'}</td></tr>
        <tr><td colspan="2" style="padding:2px 0;font-size:14px;color:#64748b;">Tax</td><td style="padding:2px 0;font-size:14px;text-align:right;color:#0f172a;">${money(order.taxAmount)}</td></tr>
        <tr><td colspan="2" style="padding:10px 0 0;font-size:16px;font-weight:700;color:#0f172a;">Total</td><td style="padding:10px 0 0;font-size:16px;font-weight:700;text-align:right;color:#0f172a;">${money(order.totalAmount)}</td></tr>
      </table>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:18px;">
        <tr>
          <td width="50%" valign="top" style="font-size:13px;line-height:1.6;color:#334155;"><strong style="color:#0f172a;">Shipping to</strong><br />${escapeHtml(addr.fullName || name)}<br />${addressLine}</td>
          <td width="50%" valign="top" style="font-size:13px;line-height:1.6;color:#334155;"><strong style="color:#0f172a;">Payment method</strong><br />${escapeHtml(order.paymentMethod.replace('_', ' '))}</td>
        </tr>
      </table>
      <p style="margin:24px 0 0;"><a href="${escapeHtml(this.config.get('FRONTEND_URL') || 'http://localhost:3000')}/account/orders" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">Track your order</a></p>`;
    const html = this.layout(`Order ${order.orderNumber} confirmed`, body);
    await this.enqueue({
      to,
      subject: `Order ${order.orderNumber} confirmed - Zapcart`,
      html,
      text: `Thanks ${name}! Order ${order.orderNumber} has been received. Total: ${money(order.totalAmount)}.`,
    });
  }

  async sendOrderStatusUpdate(
    to: string,
    name: string,
    orderNumber: string,
    status: string,
    note?: string,
    tracking?: { carrier?: string | null; trackingNumber?: string | null },
  ): Promise<void> {
    const readable = status.charAt(0) + status.slice(1).toLowerCase();
    const body = `
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">Hi ${escapeHtml(name)}, the status of order <strong>${escapeHtml(orderNumber)}</strong> has been updated to <strong>${escapeHtml(readable)}</strong>.</p>
      ${tracking?.trackingNumber ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">Carrier: <strong>${escapeHtml(tracking.carrier || 'Standard')}</strong><br />Tracking number: <strong>${escapeHtml(tracking.trackingNumber)}</strong></p>` : ''}
      ${note ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(note)}</p>` : ''}
      <p style="margin:24px 0 0;"><a href="${escapeHtml(this.config.get('FRONTEND_URL') || 'http://localhost:3000')}/account/orders" style="display:inline-block;background:#2563eb;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">View order</a></p>`;
    const html = this.layout(`Order ${orderNumber} is now ${readable}`, body);
    await this.enqueue({
      to,
      subject: `Order ${orderNumber} update: ${readable} - Zapcart`,
      html,
      text: `Order ${orderNumber} status is now ${readable}.`,
    });
  }

  async sendLowStockAlert(items: LowStockItem[]): Promise<void> {
    const adminEmail = this.config.get<string>('ADMIN_EMAIL');
    if (!adminEmail || items.length === 0) return;
    const rows = items
      .map(
        (item) => `<tr><td style="padding:8px 0;border-bottom:1px solid #e2e8f0;font-size:14px;">${escapeHtml(item.name)}${item.variantName ? ` - ${escapeHtml(item.variantName)}` : ''}<br /><span style="font-size:12px;color:#64748b;">SKU ${escapeHtml(item.sku)}</span></td><td style="padding:8px 0;border-bottom:1px solid #e2e8f0;text-align:right;font-size:14px;color:${item.quantity <= 0 ? '#dc2626' : '#d97706'};font-weight:700;">${item.quantity} left (threshold ${item.threshold})</td></tr>`,
      )
      .join('');
    const html = this.layout(
      'Low stock alert',
      `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">The following items are at or below their low-stock threshold:</p><table role="presentation" width="100%" cellspacing="0" cellpadding="0">${rows}</table>`,
    );
    await this.enqueue({
      to: adminEmail,
      subject: `Low stock alert (${items.length} item${items.length === 1 ? '' : 's'}) - Zapcart`,
      html,
      text: `Low stock: ${items.map((i) => `${i.name} (${i.quantity} left)`).join(', ')}`,
    });
  }

  async sendReturnStatusUpdate(
    to: string,
    name: string,
    returnNo: string,
    status: string,
    note?: string | null,
  ): Promise<void> {
    const readable = status
      .toLowerCase()
      .split('_')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
    const body = `
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">Hi ${escapeHtml(name)}, your return <strong>${escapeHtml(returnNo)}</strong> has been updated to <strong>${escapeHtml(readable)}</strong>.</p>
      ${note ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(note)}</p>` : ''}
      <p style="margin:24px 0 0;"><a href="${escapeHtml(this.config.get('FRONTEND_URL') || 'http://localhost:3000')}/account/orders" style="display:inline-block;background:#1046f9;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">View my orders</a></p>`;
    const html = this.layout(`Return ${returnNo} is now ${readable}`, body);
    await this.enqueue({
      to,
      subject: `Return ${returnNo} update: ${readable} - Zapcart`,
      html,
      text: `Return ${returnNo} status is now ${readable}.`,
    });
  }

  /**
   * Forwards a customer's "Ask for refund" request to the support portal inbox
   * with the product link and every order / payment / delivery detail.
   */
  async sendRefundRequestToSupport(to: string, data: SupportRefundEmailData): Promise<void> {
    const row = (label: string, value: unknown) =>
      value === null || value === undefined || value === ''
        ? ''
        : `<tr><td style="padding:5px 12px 5px 0;font-size:12px;color:#64748b;white-space:nowrap;vertical-align:top;">${escapeHtml(label)}</td><td style="padding:5px 0;font-size:13px;color:#0f172a;font-weight:600;">${escapeHtml(value)}</td></tr>`;
    const addr = data.shippingAddress || {};
    const address = [addr.line1, addr.line2, [addr.city, addr.state, addr.postalCode].filter(Boolean).join(' '), addr.country]
      .filter(Boolean)
      .join(', ');
    const photos = data.photos.length
      ? `<p style="margin:14px 0 6px;font-size:12px;font-weight:700;color:#0f172a;">Customer photos</p>${data.photos
          .map(
            (url) =>
              `<img src="${escapeHtml(this.absoluteUrl(url))}" alt="Refund evidence" style="width:86px;height:86px;object-fit:cover;border-radius:8px;margin:0 6px 6px 0;border:1px solid #e2e8f0;" />`,
          )
          .join('')}`
      : '';
    const body = `
      <p style="margin:0 0 14px;font-size:15px;line-height:1.6;color:#334155;">A customer asked for a refund. Every detail and the product link are below.</p>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:12px;">
        ${row('Ticket', data.ticketNo)}
        ${row('Priority', data.priority.toUpperCase())}
        ${row('Product', `${data.productName}${data.variantName ? ` · ${data.variantName}` : ''}`)}
        ${row('SKU', data.sku)}
        ${row('Quantity', data.quantity)}
        ${row('Requested refund', `${data.currency} ${Number(data.unitPrice * data.quantity).toFixed(2)}`)}
        ${row('Reason', data.reasonLabel)}
        ${data.serialNo ? row('Serial / IMEI', data.serialNo) : ''}
        ${data.productLink ? row('Product link', data.productLink) : ''}
        ${row('Order', data.orderNumber)}
        ${row('Order status', `${data.orderStatus} · ${data.paymentStatus}`)}
        ${data.paymentMethod ? row('Payment method', data.paymentMethod.replace('_', ' ')) : ''}
        ${data.deliveredAt ? row('Delivered at', data.deliveredAt.toISOString()) : ''}
        ${data.storeName ? row('Store', data.storeName) : ''}
        ${data.storeLocation ? row('Store location', data.storeLocation) : ''}
        ${data.storePhone ? row('Store phone', data.storePhone) : ''}
        ${data.warehouseName ? row('Fulfilled from warehouse', `${data.warehouseName}${data.warehouseCode ? ` (${data.warehouseCode})` : ''}`) : ''}
        ${data.warehouseLocation ? row('Warehouse location', data.warehouseLocation) : ''}
        ${data.warehousePhone ? row('Warehouse phone', data.warehousePhone) : ''}
        ${data.deliveryPartner ? row('Delivery person', data.deliveryPartner) : ''}
        ${data.deliveryPartnerPhone ? row('Delivery phone', data.deliveryPartnerPhone) : ''}
        ${data.deliveryVehicle ? row('Vehicle', data.deliveryVehicle) : ''}
        ${data.deliveryStatus ? row('Delivery status', data.deliveryStatus) : ''}
        ${data.tracking ? row('Tracking', data.tracking) : ''}
        ${data.returnNo ? row('Return request', `${data.returnNo} (started automatically)`) : ''}
        ${row('Customer', data.customerName)}
        ${row('Email', data.customerEmail)}
        ${row('Phone', data.customerPhone)}
        ${address ? row('Shipping address', address) : ''}
      </table>
      ${
        data.description
          ? `<p style="margin:0 0 6px;font-size:12px;font-weight:700;color:#0f172a;">Customer description</p><p style="margin:0 0 12px;font-size:14px;line-height:1.6;color:#334155;">${escapeHtml(data.description)}</p>`
          : ''
      }
      ${photos}
      ${
        data.productLink
          ? `<p style="margin:20px 0 0;"><a href="${escapeHtml(data.productLink)}" style="display:inline-block;background:#1046f9;color:#ffffff;text-decoration:none;padding:11px 20px;border-radius:8px;font-weight:700;font-size:13px;">Open product page</a></p>`
          : ''
      }`;
    const html = this.layout(`Refund request ${data.ticketNo} · ${data.productName}`, body);
    const text = [
      `Refund request ${data.ticketNo} (${data.priority})`,
      `Product: ${data.productName} (SKU ${data.sku}) ×${data.quantity}`,
      `Reason: ${data.reasonLabel}`,
      `Order: ${data.orderNumber} (${data.orderStatus}/${data.paymentStatus})`,
      data.storeName ? `Store: ${data.storeName}` : '',
      data.warehouseName
        ? `Warehouse: ${data.warehouseName}${data.warehouseCode ? ` (${data.warehouseCode})` : ''}${data.warehouseLocation ? ` · ${data.warehouseLocation}` : ''}`
        : '',
      data.deliveryPartner
        ? `Delivery: ${data.deliveryPartner}${data.deliveryPartnerPhone ? ` (${data.deliveryPartnerPhone})` : ''}${data.deliveryVehicle ? ` · ${data.deliveryVehicle}` : ''}`
        : '',
      data.productLink ? `Product link: ${data.productLink}` : '',
      `Customer: ${data.customerName} <${data.customerEmail}> ${data.customerPhone ?? ''}`,
      data.description ? `Description: ${data.description}` : '',
    ]
      .filter(Boolean)
      .join('\n');
    await this.enqueue({
      to,
      subject: `[Support] Refund request ${data.ticketNo} · ${data.productName} · ${data.orderNumber}`,
      html,
      text,
      replyTo: data.customerEmail,
    });
  }

  /** Confirmation / status update email for a support refund request. */
  async sendSupportTicketUpdate(
    to: string,
    name: string,
    ticketNo: string,
    productName: string,
    status: string,
    note?: string | null,
  ): Promise<void> {
    const readable = status
      .toLowerCase()
      .split('_')
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(' ');
    const body = `
      <p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">Hi ${escapeHtml(name)}, your support request <strong>${escapeHtml(ticketNo)}</strong> for <strong>${escapeHtml(productName)}</strong> is now <strong>${escapeHtml(readable)}</strong>.</p>
      ${note ? `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#334155;">${escapeHtml(note)}</p>` : ''}
      <p style="margin:24px 0 0;"><a href="${escapeHtml(this.config.get('FRONTEND_URL') || 'http://localhost:3000')}/account/orders" style="display:inline-block;background:#1046f9;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">View my orders</a></p>`;
    const html = this.layout(`Support request ${ticketNo} is now ${readable}`, body);
    await this.enqueue({
      to,
      subject: `Support request ${ticketNo} update: ${readable} - Zapcart`,
      html,
      text: `Support request ${ticketNo} status is now ${readable}.`,
    });
  }

  private absoluteUrl(url: string): string {
    if (/^https?:\/\//i.test(url)) return url;
    const backend = (this.config.get<string>('BACKEND_URL') || 'http://localhost:5000').replace(/\/+$/, '');
    return `${backend}${url.startsWith('/') ? '' : '/'}${url}`;
  }
}

export interface SupportRefundEmailData {
  ticketNo: string;
  productName: string;
  productLink: string | null;
  productImageUrl?: string | null;
  sku: string;
  variantName?: string | null;
  quantity: number;
  unitPrice: number;
  currency: string;
  serialNo?: string | null;
  reasonLabel: string;
  description?: string | null;
  photos: string[];
  orderNumber: string;
  orderStatus: string;
  paymentStatus: string;
  paymentMethod?: string | null;
  deliveredAt?: Date | null;
  shippingAddress: Record<string, unknown>;
  customerName: string;
  customerEmail: string;
  customerPhone?: string | null;
  returnNo?: string | null;
  storeName?: string | null;
  storeLocation?: string | null;
  storePhone?: string | null;
  warehouseName?: string | null;
  warehouseCode?: string | null;
  warehouseLocation?: string | null;
  warehousePhone?: string | null;
  deliveryPartner?: string | null;
  deliveryPartnerPhone?: string | null;
  deliveryVehicle?: string | null;
  deliveryStatus?: string | null;
  tracking?: string | null;
  priority: string;
}
