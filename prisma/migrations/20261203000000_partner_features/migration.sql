-- Partner features: requests, notifications, payouts

CREATE TABLE `PartnerRequest` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `partnerId` INT NOT NULL,
  `companyName` VARCHAR(191) NOT NULL,
  `type` VARCHAR(191) NOT NULL,
  `subject` VARCHAR(191) NOT NULL,
  `message` LONGTEXT NOT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'PENDING',
  `adminNote` LONGTEXT NULL,
  `processedBy` INT NULL,
  `processedAt` DATETIME(3) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `PartnerRequest_partnerId_fkey` FOREIGN KEY (`partnerId`) REFERENCES `PartnerCompany`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX `PartnerRequest_partnerId_idx` (`partnerId`),
  INDEX `PartnerRequest_status_idx` (`status`),
  INDEX `PartnerRequest_companyName_idx` (`companyName`),
  INDEX `PartnerRequest_createdAt_idx` (`createdAt`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `CompanyNotification` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `partnerId` INT NOT NULL,
  `title` VARCHAR(191) NOT NULL,
  `message` LONGTEXT NOT NULL,
  `isRead` BOOLEAN NOT NULL DEFAULT false,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  CONSTRAINT `CompanyNotification_partnerId_fkey` FOREIGN KEY (`partnerId`) REFERENCES `PartnerCompany`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX `CompanyNotification_partnerId_idx` (`partnerId`),
  INDEX `CompanyNotification_partnerId_isRead_idx` (`partnerId`, `isRead`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `PartnerPayout` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `partnerId` INT NOT NULL,
  `period` VARCHAR(191) NOT NULL,
  `grossEarnings` DOUBLE NOT NULL,
  `commissionRate` DOUBLE NOT NULL,
  `commissionAmount` DOUBLE NOT NULL,
  `netAmount` DOUBLE NOT NULL,
  `status` VARCHAR(191) NOT NULL DEFAULT 'PAID',
  `paidAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `paymentRef` VARCHAR(191) NULL,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updatedAt` DATETIME(3) NOT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `PartnerPayout_partnerId_period_key` (`partnerId`, `period`),
  CONSTRAINT `PartnerPayout_partnerId_fkey` FOREIGN KEY (`partnerId`) REFERENCES `PartnerCompany`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX `PartnerPayout_partnerId_idx` (`partnerId`),
  INDEX `PartnerPayout_period_idx` (`period`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
