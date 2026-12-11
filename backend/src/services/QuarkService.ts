import { AxiosInstance, AxiosHeaders } from "axios";
import { logger } from "../utils/logger";
import { createAxiosInstance } from "../utils/axiosInstance";
import { injectable } from "inversify";
import { Request } from "express";
import UserSetting from "../models/UserSetting";
import {
  ShareInfoResponse,
  FolderListResponse,
  QuarkFolderItem,
  SaveFileParams,
} from "../types/cloud";
import { ICloudStorageService } from "@/types/services";
import { decryptSecret } from "../utils/secret";
import GlobalSetting from "../models/GlobalSetting";
import { providerShareFailure, QuarkSaveRejectedError } from "../utils/subscriptionSources";

interface QuarkShareInfo {
  stoken?: string;
  pwdId?: string;
  fileSize?: number;
  list: {
    fid: string;
    file_name: string;
    file_type: number;
    share_fid_token: string;
    size?: number;
    updated_at?: number;
    created_at?: number;
  }[];
}

@injectable()
export class QuarkService implements ICloudStorageService {
  private api: AxiosInstance;
  private cookie: string = "";

  constructor() {
    this.api = createAxiosInstance(
      "https://drive-h.quark.cn",
      AxiosHeaders.from({
        cookie: this.cookie,
        accept: "application/json, text/plain, */*",
        "accept-language": "zh-CN,zh;q=0.9,en;q=0.8,en-GB;q=0.7,en-US;q=0.6",
        "content-type": "application/json",
        priority: "u=1, i",
        "sec-ch-ua": '"Microsoft Edge";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
        "sec-ch-ua-mobile": "?0",
        "sec-ch-ua-platform": '"Windows"',
        "sec-fetch-dest": "empty",
        "sec-fetch-mode": "cors",
        "sec-fetch-site": "same-site",
      })
    );

    this.api.interceptors.request.use((config) => {
      config.headers.cookie = this.cookie;
      return config;
    });
  }

  async setCookie(req: Request): Promise<void> {
    const userId = req.user?.userId;
    const userSetting = await UserSetting.findOne({
      where: { userId },
    });
    const cookie = userSetting?.dataValues.quarkCookie || (await GlobalSetting.findOne())?.quarkCookie;
    if (!cookie) throw new Error("请先设置夸克网盘cookie");
    this.cookie = decryptSecret(cookie);
  }

  async setCookieValue(cookie: string): Promise<void> {
    if (!cookie) throw new Error("请先设置夸克网盘cookie");
    this.cookie = cookie;
  }

  async getShareInfo(pwdId: string, passcode = "", options: { firstPageOnly?: boolean; parentFid?: string } = {}): Promise<ShareInfoResponse> {
    const response = await this.api.post(
      `/1/clouddrive/share/sharepage/token?pr=ucpro&fr=pc&uc_param_str=&__dt=994&__t=${Date.now()}`,
      {
        pwd_id: pwdId,
        passcode,
      }
    );
    if (response.data?.status === 200 && response.data.data) {
      const fileInfo = response.data.data;
      if (fileInfo.stoken) {
        const res = await this.getShareList(pwdId, fileInfo.stoken, options.parentFid || "0", options.firstPageOnly);
        return {
          data: res,
        };
      }
    }
    throw providerShareFailure(response.data);
  }

  async getShareList(pwdId: string, stoken: string, parentFid = "0", firstPageOnly = false): Promise<ShareInfoResponse["data"]> {
    const pageSize = 100;
    const allItems: QuarkShareInfo["list"] = [];
    let firstPageData: any;
    for (let page = 1; page <= 50; page += 1) {
      const response = await this.api.get("/1/clouddrive/share/sharepage/detail", {
        params: {
          pr: "ucpro",
          fr: "pc",
          uc_param_str: "",
          pwd_id: pwdId,
          stoken,
          pdir_fid: parentFid,
          force: "0",
          _page: String(page),
          _size: String(pageSize),
          _fetch_banner: "1",
          _fetch_share: "1",
          _fetch_total: "1",
          _sort: "file_type:asc,updated_at:desc",
          __dt: "1589",
          __t: Date.now(),
        },
      });
      const pageData = response.data?.data;
      if (!pageData || !Array.isArray(pageData.list) || (response.data?.status !== undefined && response.data.status !== 200)) throw providerShareFailure(response.data);
      if (page === 1) firstPageData = pageData;
      const items = (pageData.list || []).filter((item: QuarkShareInfo["list"][0]) => item.fid);
      allItems.push(...items);
      if (firstPageOnly || items.length < pageSize) break;
    }
    if (firstPageData) {
      const list = allItems.map((folder: QuarkShareInfo["list"][0]) => ({
        fileId: folder.fid,
        fileName: folder.file_name,
        fileIdToken: folder.share_fid_token,
        fileType: folder.file_type,
        fileSize: folder.size || 0,
        updatedAt: this.timestamp(folder.updated_at || folder.created_at),
      }));
      return {
        list,
        pwdId,
        stoken,
        fileSize: firstPageData.share?.size || 0,
      };
    }
    return { list: [] };
  }

  private timestamp(value: unknown): number | undefined {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric;
    if (typeof value === "string") {
      const parsed = Date.parse(value);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return undefined;
  }

  async getShareChildren(pwdId: string, stoken: string, parentFid: string): Promise<ShareInfoResponse> {
    if (!pwdId || !stoken || !parentFid) throw new Error("分享目录参数不完整");
    return { data: await this.getShareList(pwdId, stoken, parentFid) };
  }

  async getFolderList(parentCid = "0"): Promise<FolderListResponse> {
    const response = await this.api.get("/1/clouddrive/file/sort", {
      params: {
        pr: "ucpro",
        fr: "pc",
        uc_param_str: "",
        pdir_fid: parentCid,
        _page: "1",
        _size: "100",
        _fetch_total: "false",
        _fetch_sub_dirs: "1",
        _sort: "",
        __dt: "2093126",
        __t: Date.now(),
      },
    });
    if (response.data?.data && response.data.data.list) {
      const data = response.data.data.list
        .filter((item: QuarkFolderItem) => item.fid && item.file_type === 0)
        .map((folder: QuarkFolderItem) => ({
          cid: folder.fid,
          name: folder.file_name,
          path: [],
        }));
      return {
        data,
      };
    } else {
      const message = "获取夸克目录列表失败:" + response.data.error;
      logger.error(message);
      throw new Error(message);
    }
  }

  async createFolder(params: { parentCid: string; name: string }): Promise<{ data: { cid: string; name: string }; message?: string }> {
    const response = await this.api.post("/1/clouddrive/file", {
      pdir_fid: params.parentCid,
      file_name: params.name,
      dir_path: "",
      dir_init_lock: false,
    }, {
      params: { pr: "ucpro", fr: "pc", uc_param_str: "", __t: Date.now() },
    });
    const body = response.data;
    const folder = body?.data;
    if (body?.status !== 200 && body?.code !== 0 && !folder?.fid) {
      throw new Error(body?.message || body?.error || "夸克文件夹创建失败");
    }
    return {
      data: { cid: String(folder?.fid || ""), name: params.name },
      message: body?.message,
    };
  }

  async saveSharedFile(params: SaveFileParams): Promise<{ message: string; data: unknown }> {
    const quarkParams = {
      fid_list: params.fids,
      fid_token_list: params.fidTokens,
      to_pdir_fid: params.folderId,
      pwd_id: params.shareCode,
      stoken: params.receiveCode,
      pdir_fid: "0",
      scene: "link",
    };
    try {
      const response = await this.api.post(
        `/1/clouddrive/share/sharepage/save?pr=ucpro&fr=pc&uc_param_str=&__dt=208097&__t=${Date.now()}`,
        quarkParams
      );

      const envelopeState = (body: any): "success" | "rejected" | "unknown" => {
        if (!body || typeof body !== "object" || Array.isArray(body)) return "unknown";
        const entries = [[body.status, 200], [body.code, 0]] as const;
        let confirmed = false;
        for (const [value, expected] of entries) {
          if (value === undefined) continue;
          if ((typeof value !== "number" && typeof value !== "string") || String(value).trim() === "" || !Number.isFinite(Number(value))) return "unknown";
          if (Number(value) !== expected) return "rejected";
          confirmed = true;
        }
        return confirmed ? "success" : "unknown";
      };
      const submissionState = envelopeState(response.data);
      if (submissionState === "rejected") throw new QuarkSaveRejectedError();
      if (submissionState !== "success") throw new Error("夸克转存响应未确认，请人工核对目标网盘");
      const rawTaskId = response.data?.data?.task_id || response.data?.data?.task?.task_id;
      const taskId = typeof rawTaskId === "number" && Number.isSafeInteger(rawTaskId) && rawTaskId > 0 ? String(rawTaskId) : typeof rawTaskId === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(rawTaskId) && rawTaskId !== "0" ? rawTaskId : undefined;
      // Request acceptance alone does not prove any file was saved. Only the
      // completed task with the exact returned ID can advance subscription state.
      if (!taskId) throw new Error("夸克未返回可确认的转存任务，请人工核对目标网盘");
      {
        let completed = false;
        let lastTask: any = response.data?.data;
        for (let attempt = 0; attempt < 30; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
          const taskResponse = await this.api.get("/1/clouddrive/task", { params: { pr: "ucpro", fr: "pc", task_id: taskId, __t: Date.now() } });
          if (envelopeState(taskResponse.data) !== "success") throw new Error("夸克任务查询响应未确认，请人工核对目标网盘");
          const taskData = taskResponse.data?.data;
          const candidates = Array.isArray(taskData) ? taskData : [taskData?.task || taskData];
          const task = candidates.find((item: any) => item && String(item.task_id || item.id) === taskId);
          if (task) lastTask = task;
          const status = Number(task?.status);
          if (status === 3 || task?.state === "failed" || task?.status === "failed") throw new QuarkSaveRejectedError();
          if (status === 2 || task?.state === "success" || task?.status === "success") { completed = true; break; }
        }
        if (!completed) throw new Error("夸克转存任务超时");
        response.data.data = lastTask;
      }

      return {
        message: response.data.message,
        data: response.data.data,
      };
    } catch (error) {
      if (error instanceof QuarkSaveRejectedError) throw error;
      throw new Error(error instanceof Error ? error.message : "未知错误");
    }
  }
}
