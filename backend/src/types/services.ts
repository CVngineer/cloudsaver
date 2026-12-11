import { Request } from "express";
import { ShareInfoResponse, FolderListResponse, SaveFileParams, CreateFolderParams, CreateFolderResponse } from "./cloud";

export interface ICloudStorageService {
  setCookie(req: Request): Promise<void>;
  getShareInfo(shareCode: string, receiveCode?: string): Promise<ShareInfoResponse>;
  getFolderList(parentCid?: string): Promise<FolderListResponse>;
  createFolder?(params: CreateFolderParams): Promise<CreateFolderResponse>;
  saveSharedFile(params: SaveFileParams): Promise<any>;
}
