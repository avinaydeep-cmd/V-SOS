-- Add optional scrypt password hash column to users for password login
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS password_hash TEXT;
