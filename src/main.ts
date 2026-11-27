import 'dotenv/config';
import { ValidationPipe } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { configureApp } from './security/configure-app.js';
import { allowedOrigins } from './security/session-cookie.js';

async function bootstrap() {
  const app = await NestFactory.create(AppModule, { rawBody: true }); // raw body: needed to verify webhook signatures
  app.setGlobalPrefix('api');
  configureApp(app);
  // CORS without credentials: the website reaches the API through its own /api
  // path, so no other origin ever needs to send the session cookie here
  app.enableCors({ origin: allowedOrigins() });
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
  app.enableShutdownHooks();
  await app.listen(process.env.PORT ?? 4000);
}
await bootstrap();
