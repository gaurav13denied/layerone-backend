import { Controller, Get } from '@nestjs/common';
import { Public } from './common/auth.guard.js';

@Controller()
export class AppController {
  @Public()
  @Get('health')
  health() {
    return { ok: true };
  }
}
