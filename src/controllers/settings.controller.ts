import { Request, Response, NextFunction } from "express";
import prisma from "../config/database";
import { AuthRequest } from "../middlewares/auth.middleware";
import { AppError } from "../utils/appError";
import { deleteCloudinaryImage } from "../lib/cloudinary";
import { log as logActivity } from "../utils/activityLogger";
import { sendSms, assertSmsConfigured } from "../services/sms.service";

// ── In-memory settings cache ──────────────────────────────────────────────────
// /api/v1/settings was being called 4-6 times per page load and took 2500ms
// each time (MongoDB Atlas cold connection latency). This cache serves all
// repeat reads within a 5-minute window from memory — single DB hit per TTL.
let _settingsCache: any = null;
let _settingsCacheAt = 0;
const SETTINGS_TTL = 5 * 60 * 1000; // 5 minutes

export function invalidateSettingsCache() {
  _settingsCache = null;
  _settingsCacheAt = 0;
  console.log("[settings] Cache invalidated");
}

async function getOrFetchSettings() {
  const now = Date.now();
  if (_settingsCache && now - _settingsCacheAt < SETTINGS_TTL) {
    return _settingsCache;
  }
  console.log("[settings] Cache miss — fetching from DB");
  let settings = await prisma.siteSetting.findFirst();
  if (!settings) {
    settings = await prisma.siteSetting.create({ data: {} });
  }
  _settingsCache = settings;
  _settingsCacheAt = now;
  return settings;
}

// GET /api/v1/settings
export const getSettings = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const settings = await getOrFetchSettings();

    // Strip sensitive fields for non-admins
    const isAdmin = (req as AuthRequest).user?.role === "ADMIN";
    if (!isAdmin) {
      const {
        paystackSecretKey,
        smtpPassword,
        smsApiKey,
        smtpUser,
        smtpHost,
        smtpPort,
        ...publicSettings
      } = settings as any;
      return res
        .status(200)
        .json({ success: true, data: { settings: publicSettings } });
    }

    res.status(200).json({ success: true, data: { settings } });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings  (admin only)
export const updateSettings = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    let settings = await prisma.siteSetting.findFirst();
    if (!settings) {
      settings = await prisma.siteSetting.create({ data: {} });
    }

    // ✅ Filter out invalid fields and clean the data
    const validFields = [
      "siteName",
      "siteDescription",
      "siteKeywords",
      "logo",
      "favicon",
      "primaryColor",
      "secondaryColor",
      "accentColor",
      "email",
      "phone",
      "address",
      "whatsapp",
      "facebook",
      "instagram",
      "twitter",
      "linkedin",
      "currency",
      "currencySymbol",
      "taxRate",
      "smtpHost",
      "smtpPort",
      "smtpUser",
      "smtpPassword",
      "emailFrom",
      "emailFromName",
      "smsProvider",
      "smsApiKey",
      "smsSenderId",
      "paystackPublicKey",
      "paystackSecretKey",
      "googleAnalyticsId",
      "facebookPixelId",
      "metaTitle",
      "metaDescription",
      "metaImage",
      "metaKeywords", // ✅ Added
      "headerBanner",
      "showHeaderBanner",
      "maintenanceMode",
      "maintenanceMessage",
      "allowGuestCheckout",
      "hidePricing",
      "hidePricesUntilLogin",
      "adminNotificationEmails", // JSON array of emails that receive admin alerts
    ];

    // ✅ Only keep valid fields and remove undefined/empty strings
    const data: any = {};
    for (const [key, value] of Object.entries(req.body)) {
      if (validFields.includes(key) && value !== undefined && value !== "") {
        data[key] = value;
      }
    }

    // ✅ Handle special cases for boolean fields
    if (req.body.showHeaderBanner !== undefined) {
      data.showHeaderBanner = Boolean(req.body.showHeaderBanner);
    }
    if (req.body.maintenanceMode !== undefined) {
      data.maintenanceMode = Boolean(req.body.maintenanceMode);
    }
    if (req.body.allowGuestCheckout !== undefined) {
      data.allowGuestCheckout = Boolean(req.body.allowGuestCheckout);
    }
    if (req.body.hidePricing !== undefined) {
      data.hidePricing = Boolean(req.body.hidePricing);
    }
    if (req.body.hidePricesUntilLogin !== undefined) {
      data.hidePricesUntilLogin = Boolean(req.body.hidePricesUntilLogin);
    }

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();

    logActivity({
      userId: (req as AuthRequest).user?.userId,
      action: "update settings",
      entity: "settings",
      metadata: { changedFields: Object.keys(data) },
      req,
    });

    res.status(200).json({
      success: true,
      message: "Settings updated",
      data: { settings: updated },
    });
  } catch (error: any) {
    console.error("Settings update error:", error);
    next(error);
  }
};

// PUT /api/v1/settings/branding
export const updateBranding = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      siteName,
      siteDescription,
      logo,
      favicon,
      primaryColor,
      secondaryColor,
      accentColor,
    } = req.body;

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const data: any = {};
    if (siteName !== undefined) data.siteName = siteName;
    if (siteDescription !== undefined) data.siteDescription = siteDescription;
    if (primaryColor !== undefined) data.primaryColor = primaryColor;
    if (secondaryColor !== undefined) data.secondaryColor = secondaryColor;
    if (accentColor !== undefined) data.accentColor = accentColor;

    // If a new logo is uploaded, delete the old one from Cloudinary
    if (logo !== undefined) {
      if (logo && settings.logo && logo !== settings.logo) {
        await deleteCloudinaryImage(settings.logo);
      }
      data.logo = logo;
    }

    // If a new favicon is uploaded, delete the old one from Cloudinary
    if (favicon !== undefined) {
      if (favicon && settings.favicon && favicon !== settings.favicon) {
        await deleteCloudinaryImage(settings.favicon);
      }
      data.favicon = favicon;
    }

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Branding updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/contact
export const updateContactInfo = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      email,
      phone,
      address,
      whatsapp,
      facebook,
      instagram,
      twitter,
      linkedin,
      contactEmail,
      contactPhone,
      contactAddress,
      contactWhatsapp,
    } = req.body;

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const data: any = {};
    if (email !== undefined) data.email = email;
    if (phone !== undefined) data.phone = phone;
    if (address !== undefined) data.address = address;
    if (whatsapp !== undefined) data.whatsapp = whatsapp;
    if (facebook !== undefined) data.facebook = facebook;
    if (instagram !== undefined) data.instagram = instagram;
    if (twitter !== undefined) data.twitter = twitter;
    if (linkedin !== undefined) data.linkedin = linkedin;

    // Contact page specific
    if (contactEmail !== undefined) data.contactEmail = contactEmail;
    if (contactPhone !== undefined) data.contactPhone = contactPhone;
    if (contactAddress !== undefined) data.contactAddress = contactAddress;
    if (contactWhatsapp !== undefined) data.contactWhatsapp = contactWhatsapp;

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Contact info updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/hero-slides
export const updateHeroSlides = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { heroSlides } = req.body;

    if (!Array.isArray(heroSlides)) {
      return res
        .status(400)
        .json({ success: false, message: "heroSlides must be an array" });
    }

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data: { heroSlides },
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Hero slides updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/hero-banners
export const updateHeroBanners = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { heroBanners } = req.body;

    if (!Array.isArray(heroBanners)) {
      return res
        .status(400)
        .json({ success: false, message: "heroBanners must be an array" });
    }

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data: { heroBanners },
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Hero banners updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/card-hero-slides
// Manages the Bell-Italia-style card hero (3 cards per slide)
export const updateCardHeroSlides = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { cardHeroSlides, heroDisplayType } = req.body;

    const updateData: any = {};

    if (cardHeroSlides !== undefined) {
      if (!Array.isArray(cardHeroSlides)) {
        return res
          .status(400)
          .json({ success: false, message: "cardHeroSlides must be an array" });
      }
      updateData.cardHeroSlides = cardHeroSlides;
    }

    // heroDisplayType: "classic" | "card" | "both"
    if (heroDisplayType !== undefined) {
      updateData.heroDisplayType = heroDisplayType;
    }

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data: updateData,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Card hero slides updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/trust-badges
export const updateTrustBadges = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { trustBadges } = req.body;

    if (!Array.isArray(trustBadges)) {
      return res
        .status(400)
        .json({ success: false, message: "trustBadges must be an array" });
    }

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data: { trustBadges },
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Trust badges updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/about-us
export const updateAboutUs = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      aboutUsTitle,
      aboutUsContent,
      aboutUsImage,
      aboutUsMission,
      aboutUsVision,
      aboutUsValues,
      aboutUsTeam,
      aboutUsStats,
    } = req.body;

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const data: any = {};
    if (aboutUsTitle !== undefined) data.aboutUsTitle = aboutUsTitle;
    if (aboutUsContent !== undefined) data.aboutUsContent = aboutUsContent;
    if (aboutUsMission !== undefined) data.aboutUsMission = aboutUsMission;
    if (aboutUsVision !== undefined) data.aboutUsVision = aboutUsVision;
    if (aboutUsValues !== undefined) data.aboutUsValues = aboutUsValues;
    if (aboutUsTeam !== undefined) data.aboutUsTeam = aboutUsTeam;
    if (aboutUsStats !== undefined) data.aboutUsStats = aboutUsStats;

    // If a new about-us image is uploaded, delete the old one from Cloudinary
    if (aboutUsImage !== undefined) {
      if (
        aboutUsImage &&
        settings.aboutUsImage &&
        aboutUsImage !== settings.aboutUsImage
      ) {
        await deleteCloudinaryImage(settings.aboutUsImage);
      }
      data.aboutUsImage = aboutUsImage;
    }

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "About Us page updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/contact-page
export const updateContactPage = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      contactTitle,
      contactSubtitle,
      contactEmail,
      contactPhone,
      contactAddress,
      contactWhatsapp,
      contactMap,
      contactHours,
    } = req.body;

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const data: any = {};
    if (contactTitle !== undefined) data.contactTitle = contactTitle;
    if (contactSubtitle !== undefined) data.contactSubtitle = contactSubtitle;
    if (contactEmail !== undefined) data.contactEmail = contactEmail;
    if (contactPhone !== undefined) data.contactPhone = contactPhone;
    if (contactAddress !== undefined) data.contactAddress = contactAddress;
    if (contactWhatsapp !== undefined) data.contactWhatsapp = contactWhatsapp;
    if (contactMap !== undefined) data.contactMap = contactMap;
    if (contactHours !== undefined) data.contactHours = contactHours;

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Contact page updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/privacy
export const updatePrivacy = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { privacyTitle, privacyContent } = req.body;

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const data: any = {};
    if (privacyTitle !== undefined) data.privacyTitle = privacyTitle;
    if (privacyContent !== undefined) data.privacyContent = privacyContent;
    data.privacyLastUpdated = new Date();

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Privacy policy updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/terms
export const updateTerms = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { termsTitle, termsContent } = req.body;

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const data: any = {};
    if (termsTitle !== undefined) data.termsTitle = termsTitle;
    if (termsContent !== undefined) data.termsContent = termsContent;
    data.termsLastUpdated = new Date();

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Terms of service updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/notifications
// Manages the list of admin emails that receive notification alerts
export const updateNotifications = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const {
      adminNotificationEmails,
      orderStatusEmailMode,
      invoiceEmailMode,
      emailApprovalEnabled,
    } = req.body;
    const data: any = {};

    // adminNotificationEmails is optional on this endpoint now — only
    // validate/apply it if the caller actually sent it.
    if (adminNotificationEmails !== undefined) {
      if (!Array.isArray(adminNotificationEmails)) {
        return res
          .status(400)
          .json({
            success: false,
            message: "adminNotificationEmails must be an array",
          });
      }

      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      const invalid = adminNotificationEmails.filter(
        (e: any) => typeof e !== "string" || !emailRegex.test(e.trim()),
      );
      if (invalid.length > 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid email address(es): ${invalid.join(", ")}`,
        });
      }
      data.adminNotificationEmails = adminNotificationEmails.map((e: string) =>
        e.trim(),
      );
    }

    // Order status / invoice email automation — "manual" (default) or "auto"
    const validModes = ["manual", "auto"];
    if (orderStatusEmailMode !== undefined) {
      if (!validModes.includes(orderStatusEmailMode)) {
        return res.status(400).json({
          success: false,
          message: "orderStatusEmailMode must be 'manual' or 'auto'",
        });
      }
      data.orderStatusEmailMode = orderStatusEmailMode;
    }
    if (invoiceEmailMode !== undefined) {
      if (!validModes.includes(invoiceEmailMode)) {
        return res.status(400).json({
          success: false,
          message: "invoiceEmailMode must be 'manual' or 'auto'",
        });
      }
      data.invoiceEmailMode = invoiceEmailMode;
    }

    // One-time "approve from email" links — master on/off switch.
    if (emailApprovalEnabled !== undefined) {
      if (typeof emailApprovalEnabled !== "boolean") {
        return res.status(400).json({
          success: false,
          message: "emailApprovalEnabled must be a boolean",
        });
      }
      data.emailApprovalEnabled = emailApprovalEnabled;
    }

    if (Object.keys(data).length === 0) {
      return res
        .status(400)
        .json({ success: false, message: "No valid fields provided" });
    }

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "Notification settings updated",
      data: { settings: updated },
    });
  } catch (error) {
    next(error);
  }
};

// GET /api/v1/settings/sms  (admin only — wired up to support the bulk-SMS feature)
export const getSmsSettings = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const settings = await getOrFetchSettings();
    res.status(200).json({
      success: true,
      data: {
        settings: {
          smsProvider: (settings as any).smsProvider,
          smsApiKey: (settings as any).smsApiKey,
          smsSenderId: (settings as any).smsSenderId,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// PUT /api/v1/settings/sms  (admin only)
export const updateSmsSettings = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { smsProvider, smsApiKey, smsSenderId } = req.body as {
      smsProvider?: string;
      smsApiKey?: string;
      smsSenderId?: string;
    };

    let settings = await prisma.siteSetting.findFirst();
    if (!settings) settings = await prisma.siteSetting.create({ data: {} });

    const data: any = {};
    if (smsProvider !== undefined) data.smsProvider = smsProvider;
    if (smsApiKey !== undefined) data.smsApiKey = smsApiKey;
    if (smsSenderId !== undefined) data.smsSenderId = smsSenderId;

    const updated = await prisma.siteSetting.update({
      where: { id: settings.id },
      data,
    });

    invalidateSettingsCache();
    res.status(200).json({
      success: true,
      message: "SMS settings saved",
      data: {
        settings: {
          smsProvider: (updated as any).smsProvider,
          smsApiKey: (updated as any).smsApiKey,
          smsSenderId: (updated as any).smsSenderId,
        },
      },
    });
  } catch (error) {
    next(error);
  }
};

// POST /api/v1/settings/sms/test  (admin only)
// Sends a real test SMS via whichever provider is configured — surfaces the
// same "not configured" error the bulk-send flow uses, so a failed test here
// tells the admin exactly what's missing.
export const sendTestSms = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { phone } = req.body as { phone?: string };
    if (!phone) throw new AppError("Phone number is required", 400);

    await assertSmsConfigured();
    await sendSms({
      to: phone,
      message: "This is a test SMS from your admin panel. SMS sending is working correctly.",
    });

    res.status(200).json({ success: true, message: "Test SMS sent" });
  } catch (error) {
    next(error);
  }
};
