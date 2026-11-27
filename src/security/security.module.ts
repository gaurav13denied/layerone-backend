import { Global, Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { AttemptsService } from './attempts.js';
import { throttlerOptions } from './rate-limit.js';

/** Rate limiting. The guard itself is registered in AppModule, ahead of the sign-in guard. */
@Global()
@Module({
  imports: [ThrottlerModule.forRoot(throttlerOptions)],
  providers: [AttemptsService],
  exports: [AttemptsService, ThrottlerModule],
})
export class SecurityModule {}
