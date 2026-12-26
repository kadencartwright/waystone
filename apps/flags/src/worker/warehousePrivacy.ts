import { mac } from "./common.js"
import { WarehousePrivacy as Store } from "@waystone/alchemy-product/Cloudflare/WarehousePrivacy"
export { changedRows, type Erase } from "@waystone/alchemy-product/Cloudflare/WarehousePrivacy"

export class WarehousePrivacy extends Store {
  constructor(db: SqlStorage, kv: SyncKvStorage) {
    super(db, kv, mac)
  }
}
