import { QuarkOfflineService } from "./QuarkOfflineService";
import { QuarkOfflineJobService } from "./QuarkOfflineJobService";
export const quarkOfflineService = new QuarkOfflineService();
export const quarkOfflineJobs = new QuarkOfflineJobService(quarkOfflineService);
