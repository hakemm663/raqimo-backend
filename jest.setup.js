// Runs before any module is imported. config/env.ts validates process.env at
// import time and throws if the core Supabase vars are missing, so seed safe
// test values here. These never reach a real service — the tests mock the
// Supabase and email clients.
process.env.NODE_ENV = 'test';
process.env.SUPABASE_URL = 'https://test.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key-'.padEnd(40, 'x');
process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-role-'.padEnd(40, 'x');
process.env.MAIL_FROM_EMAIL = 'no-reply@raqmio.com';
process.env.SUPPORT_INBOX_EMAIL = 'raqimosupport@gmail.com';
