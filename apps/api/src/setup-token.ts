import { AppConfig } from './config';
// Explicit server-side command; this token is never returned by an HTTP endpoint.
process.stdout.write(new AppConfig().setupToken + '\n');
