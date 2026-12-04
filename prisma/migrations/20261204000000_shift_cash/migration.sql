-- Shift cash tracking: cash collected, commission, net amount

ALTER TABLE `driversvagt` ADD COLUMN `cashAmount` DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE `driversvagt` ADD COLUMN `commissionAmount` DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE `driversvagt` ADD COLUMN `netAmount` DECIMAL(10,2) NOT NULL DEFAULT 0;
