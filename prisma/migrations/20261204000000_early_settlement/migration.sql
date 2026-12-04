-- Early settlement: settlement type + fee, and shift->payout link

ALTER TABLE `PartnerPayout` DROP INDEX `partnerpayout_partnerId_period_key`;

ALTER TABLE `PartnerPayout` ADD COLUMN `settlementType` VARCHAR(191) NOT NULL DEFAULT 'REGULAR';
ALTER TABLE `PartnerPayout` ADD COLUMN `settlementFee` DOUBLE NOT NULL DEFAULT 0;

ALTER TABLE `driversvagt` ADD COLUMN `payoutId` INT NULL;
ALTER TABLE `driversvagt` ADD CONSTRAINT `driversvagt_payoutId_fkey` FOREIGN KEY (`payoutId`) REFERENCES `PartnerPayout`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE `driversvagt` ADD INDEX `driversvagt_payoutId_idx` (`payoutId`);
