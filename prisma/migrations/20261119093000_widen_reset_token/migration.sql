-- Widen resetToken columns to store full JWTs (schema declares @db.Text)
ALTER TABLE `comdriver` MODIFY `resetToken` TEXT NULL;

ALTER TABLE `user` MODIFY `resetToken` TEXT NULL;
