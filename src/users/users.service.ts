import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { sanitizeText } from '../common/utils/helpers';
import { PrismaService } from '../prisma/prisma.service';
import { CreateAddressDto, UpdateAddressDto, UpdateProfileDto } from './dto/user.dto';
import { sanitizeUser } from '../auth/auth.service';

@Injectable()
export class UsersService {
  constructor(private readonly prisma: PrismaService) {}

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        _count: { select: { orders: true, addresses: true, reviews: true } },
        ownedShop: { select: { id: true } },
        investorProfile: { select: { id: true } },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });
    if (!user) throw new NotFoundException('User not found.');
    return { ...sanitizeUser(user), counts: user._count };
  }

  async updateProfile(userId: string, dto: UpdateProfileDto) {
    const data: Prisma.UserUpdateInput = {};
    if (dto.name !== undefined) data.name = sanitizeText(dto.name, 80);
    if (dto.phone !== undefined) data.phone = sanitizeText(dto.phone, 30) || null;
    const user = await this.prisma.user.update({
      where: { id: userId },
      data,
      include: {
        ownedShop: { select: { id: true } },
        investorProfile: { select: { id: true } },
        deliveryPartner: { select: { id: true, isActive: true } },
      },
    });
    return sanitizeUser(user);
  }

  private serializeAddress<T extends { latitude: Prisma.Decimal | null; longitude: Prisma.Decimal | null }>(address: T) {
    return {
      ...address,
      latitude: address.latitude !== null ? Number(address.latitude) : null,
      longitude: address.longitude !== null ? Number(address.longitude) : null,
    };
  }

  async listAddresses(userId: string) {
    const rows = await this.prisma.address.findMany({
      where: { userId },
      orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }],
    });
    return rows.map((row) => this.serializeAddress(row));
  }

  async createAddress(userId: string, dto: CreateAddressDto) {
    const count = await this.prisma.address.count({ where: { userId } });
    const makeDefault = dto.isDefault === true || count === 0;
    return this.prisma.$transaction(async (tx) => {
      if (makeDefault) {
        await tx.address.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
      }
      const created = await tx.address.create({
        data: {
          userId,
          label: dto.label ? sanitizeText(dto.label, 30) : 'Home',
          fullName: sanitizeText(dto.fullName, 120),
          phone: sanitizeText(dto.phone, 30),
          line1: sanitizeText(dto.line1, 200),
          line2: dto.line2 ? sanitizeText(dto.line2, 200) : null,
          city: sanitizeText(dto.city, 100),
          state: dto.state ? sanitizeText(dto.state, 100) : null,
          postalCode: sanitizeText(dto.postalCode, 30),
          country: sanitizeText(dto.country || 'Sri Lanka', 80),
          latitude: dto.latitude ?? null,
          longitude: dto.longitude ?? null,
          isDefault: makeDefault,
        },
      });
      return this.serializeAddress(created);
    });
  }

  async updateAddress(userId: string, addressId: string, dto: UpdateAddressDto) {
    const existing = await this.prisma.address.findFirst({ where: { id: addressId, userId } });
    if (!existing) throw new NotFoundException('Address not found.');
    return this.prisma.$transaction(async (tx) => {
      if (dto.isDefault === true) {
        await tx.address.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
      }
      const updated = await tx.address.update({
        where: { id: addressId },
        data: {
          label: dto.label !== undefined ? sanitizeText(dto.label, 30) : undefined,
          fullName: dto.fullName !== undefined ? sanitizeText(dto.fullName, 120) : undefined,
          phone: dto.phone !== undefined ? sanitizeText(dto.phone, 30) : undefined,
          line1: dto.line1 !== undefined ? sanitizeText(dto.line1, 200) : undefined,
          line2: dto.line2 !== undefined ? sanitizeText(dto.line2, 200) || null : undefined,
          city: dto.city !== undefined ? sanitizeText(dto.city, 100) : undefined,
          state: dto.state !== undefined ? sanitizeText(dto.state, 100) || null : undefined,
          postalCode: dto.postalCode !== undefined ? sanitizeText(dto.postalCode, 30) : undefined,
          country: dto.country !== undefined ? sanitizeText(dto.country, 80) : undefined,
          latitude: dto.latitude !== undefined ? dto.latitude : undefined,
          longitude: dto.longitude !== undefined ? dto.longitude : undefined,
          isDefault: dto.isDefault,
        },
      });
      return this.serializeAddress(updated);
    });
  }

  async deleteAddress(userId: string, addressId: string) {
    const existing = await this.prisma.address.findFirst({ where: { id: addressId, userId } });
    if (!existing) throw new NotFoundException('Address not found.');
    await this.prisma.address.delete({ where: { id: addressId } });
    if (existing.isDefault) {
      const next = await this.prisma.address.findFirst({ where: { userId }, orderBy: { createdAt: 'desc' } });
      if (next) await this.prisma.address.update({ where: { id: next.id }, data: { isDefault: true } });
    }
    return { success: true };
  }

  async setDefaultAddress(userId: string, addressId: string) {
    const existing = await this.prisma.address.findFirst({ where: { id: addressId, userId } });
    if (!existing) throw new NotFoundException('Address not found.');
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.address.updateMany({ where: { userId, isDefault: true }, data: { isDefault: false } });
      return tx.address.update({ where: { id: addressId }, data: { isDefault: true } });
    });
    return this.serializeAddress(updated);
  }
}
