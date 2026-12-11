import { injectable, inject } from "inversify";
import { TYPES } from "../core/types";
import UserSetting from "../models/UserSetting";
import GlobalSetting from "../models/GlobalSetting";
import { Searcher } from "./Searcher";
import { ImageService } from "./ImageService";
import { decryptSecret, encryptSecret } from "../utils/secret";
import { validatePansouOptions, pansouDisplayFields } from "../utils/pansouOptions";

@injectable()
export class SettingService {
  constructor(@inject(TYPES.ImageService) private imageService: ImageService) {}

  async getSettings(userId: string | undefined, role: number | undefined) {
    if (!userId) {
      throw new Error("用户ID无效");
    }

    let userSettings = await UserSetting.findOne({ where: { userId: userId.toString() } });
    if (!userSettings) {
      userSettings = await UserSetting.create({
        userId: userId.toString(),
        cloud115Cookie: "",
        quarkCookie: "",
      });
    }

    const globalSetting = await GlobalSetting.findOne();
    const globalData = globalSetting ? (globalSetting.toJSON() as unknown as Record<string, unknown>) : null;
    if (globalData) {
      for (const key of ["pansouToken", "cloud115Cookie", "quarkCookie", "tmdbApiKey"]) {
        const value = decryptSecret(String(globalData[key] || ""));
        globalData[key] = value ? "********" : "";
        globalData[`${key}Configured`] = Boolean(value);
      }
    }
    const userData = userSettings.toJSON() as unknown as Record<string, unknown>;
    for (const key of ["cloud115Cookie", "quarkCookie", "taosyncToken"]) {
      const value = decryptSecret(String(userData[key] || ""));
      userData[key] = value ? "********" : "";
      userData[`${key}Configured`] = Boolean(value);
    }
    return {
      data: {
        userSettings: userData,
        globalSetting: role === 1 ? globalData : globalData ? Object.fromEntries(["isPansouEnabled", "pansouAutoCheck", "pansouCheckTimeout", "pansouCheckBatchSize"].map((key) => [key, globalData[key]])) : null,
      },
    };
  }

  async saveSettings(userId: string | undefined, role: number | undefined, settings: any) {
    if (!userId) {
      throw new Error("用户ID无效");
    }

    const { userSettings, globalSetting } = settings;
    if (role === 1 && globalSetting) {
      if (globalSetting.pansouSearchOptions !== undefined) globalSetting.pansouSearchOptions = validatePansouOptions(globalSetting.pansouSearchOptions);
      if (globalSetting.pansouDisplayFields !== undefined && (!Array.isArray(globalSetting.pansouDisplayFields) || globalSetting.pansouDisplayFields.some((key: string) => !pansouDisplayFields.includes(key)))) throw new Error("Pansou 展示字段无效");
      for (const [key, min, max] of [["pansouCheckTimeout", 1000, 60000], ["pansouCheckBatchSize", 1, 256]] as const) {
        if (globalSetting[key] !== undefined && (!Number.isInteger(globalSetting[key]) || globalSetting[key] < min || globalSetting[key] > max)) throw new Error(`${key} 须为 ${min}–${max} 的整数`);
      }
      if (globalSetting.pansouBaseUrl) {
        let url: URL;
        try { url = new URL(globalSetting.pansouBaseUrl); } catch { throw new Error("Pansou 地址格式无效"); }
        if (!["http:", "https:"].includes(url.protocol)) throw new Error("Pansou 地址仅支持 HTTP 或 HTTPS");
      }
    }
    const safeUserSettings = { ...(userSettings || {}) };
    for (const key of ["cloud115Cookie", "quarkCookie", "taosyncToken"]) {
      if (safeUserSettings[key] === "********") delete safeUserSettings[key];
      else if (safeUserSettings[key]) safeUserSettings[key] = encryptSecret(String(safeUserSettings[key]));
    }
    await UserSetting.update(safeUserSettings, { where: { userId: userId.toString() } });

    if (role === 1 && globalSetting) {
      const sanitizedGlobal = { ...globalSetting };
      for (const key of ["pansouToken", "cloud115Cookie", "quarkCookie", "tmdbApiKey"]) {
        if (sanitizedGlobal[key] === "********") delete sanitizedGlobal[key];
        else if (sanitizedGlobal[key]) sanitizedGlobal[key] = encryptSecret(String(sanitizedGlobal[key]));
      }
      await GlobalSetting.update(sanitizedGlobal, { where: {} });
    }
    await this.updateSettings();
    return { message: "保存成功" };
  }

  async updateSettings(/* 参数 */): Promise<void> {
    // ... 其他代码 ...

    // 修改这一行，使用注入的实例方法而不是静态方法
    await this.imageService.updateAxiosInstance();
    await Searcher.updateAxiosInstance();

    // ... 其他代码 ...
  }
}
