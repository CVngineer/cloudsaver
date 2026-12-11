import { Router } from "express";
import { container } from "../inversify.config";
import { TYPES } from "../core/types";
import { Cloud115Controller } from "../controllers/cloud115";
import { QuarkController } from "../controllers/quark";
import { ResourceController } from "../controllers/resource";
import { DoubanController } from "../controllers/douban";
import { ImageController } from "../controllers/teleImages";
import { SettingController } from "../controllers/setting";
import { UserController } from "../controllers/user";
import { SponsorsController } from "../controllers/sponsors";
import { AutomationController } from "../controllers/automation";
import { PansouController } from "../controllers/pansou";
import { QuarkOfflineController } from "../controllers/quarkOffline";
import { torrentUpload } from "../middleware/torrentUpload";
import { importTorrentFile } from "../controllers/torrentImport";
import { MediaRankingController } from "../controllers/mediaRankings";

const router = Router();

// 获取控制器实例
const cloud115Controller = container.get<Cloud115Controller>(TYPES.Cloud115Controller);
const quarkController = container.get<QuarkController>(TYPES.QuarkController);
const resourceController = container.get<ResourceController>(TYPES.ResourceController);
const doubanController = container.get<DoubanController>(TYPES.DoubanController);
const imageController = container.get<ImageController>(TYPES.ImageController);
const settingController = container.get<SettingController>(TYPES.SettingController);
const userController = container.get<UserController>(TYPES.UserController);
const sponsorsController = container.get<SponsorsController>(TYPES.SponsorsController);
const automationController = container.get<AutomationController>(TYPES.AutomationController);
const pansouController = container.get<PansouController>(TYPES.PansouController);
// Shared preview/job runtime still creates a separate credential adapter per user.
const quarkOfflineController = new QuarkOfflineController();
const mediaRankingController = new MediaRankingController();

// 用户相关路由
router.post("/user/login", (req, res) => userController.login(req, res));
router.post("/user/register", (req, res) => userController.register(req, res));

// 图片相关路由
router.get("/tele-images", (req, res) => imageController.getImages(req, res));
router.get("/poster/search", (req, res) => imageController.getPoster(req, res));

// 设置相关路由
router.get("/setting/get", (req, res) => settingController.get(req, res));
router.post("/setting/save", (req, res) => settingController.save(req, res));

// 资源搜索
router.get("/search", (req, res) => resourceController.search(req, res));
router.get("/pansou/search", (req, res) => pansouController.search(req, res));
router.post("/pansou/search", (req, res) => pansouController.search(req, res));
router.post("/pansou/check-links", (req, res) => pansouController.checkLinks(req, res));
router.get("/pansou/health", (req, res) => pansouController.health(req, res));

router.get("/actions", (req, res) => automationController.listActions(req, res));
router.post("/actions", (req, res) => automationController.saveAction(req, res));
router.delete("/actions/:id", (req, res) => automationController.deleteAction(req, res));
router.get("/actions/:id/logs", (req, res) => automationController.actionLogs(req, res));
router.post("/actions/:id/execute", (req, res) => automationController.executeAction(req, res));
router.get("/subscriptions", (req, res) => automationController.listSubscriptions(req, res));
router.post("/subscriptions", (req, res) => automationController.saveSubscription(req, res));
router.post("/subscriptions/preview", (req, res) => automationController.previewSubscription(req, res));
router.get("/subscriptions/:id/logs", (req, res) => automationController.subscriptionLogs(req, res));
router.delete("/subscriptions/:id", (req, res) => automationController.deleteSubscription(req, res));
router.post("/subscriptions/:id/run", (req, res) => automationController.runSubscription(req, res));
router.post("/subscriptions/:id/check", (req, res) => automationController.checkSubscriptionSources(req, res));
router.post("/subscriptions/:id/search", (req, res) => automationController.searchSubscriptionSources(req, res));

// 获取赞助者列表
router.get("/sponsors", (req, res) => sponsorsController.get(req, res));

// 115网盘相关
router.get("/cloud115/share-info", (req, res) => cloud115Controller.getShareInfo(req, res));
router.get("/cloud115/folders", (req, res) => cloud115Controller.getFolderList(req, res));
router.post("/cloud115/folders", (req, res) => cloud115Controller.createFolder(req, res));
router.post("/cloud115/save", (req, res) => cloud115Controller.saveFile(req, res));

// 夸克网盘相关
router.get("/quark/share-info", (req, res) => quarkController.getShareInfo(req, res));
router.get("/quark/share-children", (req, res) => quarkController.getShareChildren(req, res));
router.get("/quark/folders", (req, res) => quarkController.getFolderList(req, res));
router.post("/quark/folders", (req, res) => quarkController.createFolder(req, res));
router.post("/quark/save", (req, res) => quarkController.saveFile(req, res));
router.get("/quark/offline/capabilities", (req, res) => quarkOfflineController.capabilities(req, res));
router.post("/quark/offline/parse", (req, res) => quarkOfflineController.parse(req, res));
router.post("/quark/offline/torrent/import", torrentUpload, importTorrentFile);
router.post("/quark/offline/jobs", (req, res) => quarkOfflineController.createJob(req, res));
router.get("/quark/offline/jobs", (req, res) => quarkOfflineController.listJobs(req, res));
router.get("/quark/offline/jobs/:id", (req, res) => quarkOfflineController.getJob(req, res));

// 获取豆瓣热门列表
router.get("/douban/hot", (req, res) => doubanController.getDoubanHotList(req, res));
router.get("/media-rankings/catalog", (req, res) => mediaRankingController.catalog(req, res));
router.get("/media-rankings/list", (req, res) => mediaRankingController.list(req, res));

export default router;
