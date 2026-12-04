-- Cash rides deduction + company info fields

ALTER TABLE `PartnerPayout` ADD COLUMN `cashEarnings` DOUBLE NOT NULL DEFAULT 0;

ALTER TABLE `Settings` ADD COLUMN `addressStreet` VARCHAR(191) NULL;
ALTER TABLE `Settings` ADD COLUMN `addressPostalCode` VARCHAR(191) NULL;
ALTER TABLE `Settings` ADD COLUMN `companyCvr` VARCHAR(191) NULL;
