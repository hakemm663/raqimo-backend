-- Add FCM token to profiles for push notifications.
-- The token is stored per user (last-registered device wins).
ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS fcm_token text;
