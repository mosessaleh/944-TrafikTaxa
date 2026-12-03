-- Partner features: requests, notifications, payouts

CREATE TABLE `partnerrequest` (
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
  CONSTRAINT `partnerrequest_partnerId_fkey` FOREIGN KEY (`partnerId`) REFERENCES `partnercompany`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX `partnerrequest_partnerId_idx` (`partnerId`),
  INDEX `partnerrequest_status_idx` (`status`),
  INDEX `partnerrequest_companyName_idx` (`companyName`),
  INDEX `partnerrequest_createdAt_idx` (`createdAt`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `companynotification` (
  `id` INT NOT NULL AUTO_INCREMENT,
  `partnerId` INT NOT NULL,
  `title` VARCHAR(191) NOT NULL,
  `message` LONGTEXT NOT NULL,
  `isRead` BOOLEAN NOT NULL DEFAULT false,
  `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  CONSTRAINT `companynotification_partnerId_fkey` FOREIGN KEY (`partnerId`) REFERENCES `partnercompany`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX `companynotification_partnerId_idx` (`partnerId`),
  INDEX `companynotification_partnerId_isRead_idx` (`partnerId`, `isRead`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `partnerpayout` (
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
  UNIQUE KEY `partnerpayout_partnerId_period_key` (`partnerId`, `period`),
  CONSTRAINT `partnerpayout_partnerId_fkey` FOREIGN KEY (`partnerId`) REFERENCES `partnercompany`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  INDEX `partnerpayout_partnerId_idx` (`partnerId`),
  INDEX `partnerpayout_period_idx` (`period`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
