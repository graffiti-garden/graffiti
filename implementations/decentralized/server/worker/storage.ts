// The public Worker accesses these buckets through its BUCKETS binding.
export { StorageBucketDO } from "./api/storage-buckets/bucket-do";

export default { fetch: () => new Response(null, { status: 404 }) };
