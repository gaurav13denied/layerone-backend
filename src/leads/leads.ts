import { Body, Controller, Post } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { IsEmail, IsObject, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Model } from 'mongoose';
import { Public } from '../common/auth.guard.js';
import { Lead } from '../schemas/index.js';

class CreateLeadDto {
  @IsString() @MinLength(2) @MaxLength(80) name: string;
  @IsString() @MinLength(7) @MaxLength(20) phone: string;
  @IsOptional() @IsEmail() email?: string;
  @IsOptional() @IsString() @MaxLength(120) farmName?: string;
  @IsOptional() @IsString() @MaxLength(20) printers?: string;
  @IsOptional() @IsString() @MaxLength(1000) message?: string;
  @IsOptional() @IsObject() utm?: Record<string, string>;
}

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'fbclid'];

/** "Book a demo" form on the marketing website. */
@Controller('leads')
export class LeadsController {
  constructor(@InjectModel(Lead.name) private readonly leads: Model<Lead>) {}

  @Public()
  @Post()
  async create(@Body() dto: CreateLeadDto) {
    const utm: Record<string, string> = {};
    for (const k of UTM_KEYS) {
      const v = dto.utm?.[k];
      if (typeof v === 'string' && v) utm[k] = v.slice(0, 200);
    }
    await this.leads.create({ ...dto, email: dto.email || undefined, utm });
    return { ok: true };
  }
}
