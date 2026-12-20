export const SERVICES = [
  { id: "EC2", label: "EC2 instances" },
  { id: "EBS", label: "EBS volumes" },
  { id: "EIP", label: "Elastic IPs" },
  { id: "NAT", label: "NAT gateways" },
  { id: "ELB", label: "Load balancers (v2)" },
  { id: "RDS", label: "RDS DB instances" },
  { id: "SNAPSHOT", label: "Owned EBS snapshots" },
  { id: "EKS", label: "EKS clusters" },
  { id: "S3", label: "S3 general-purpose buckets" },
  { id: "LOGS", label: "CloudWatch log groups" },
  { id: "ECS", label: "ECS services" },
  { id: "LAMBDA", label: "Lambda functions" },
  { id: "ASG", label: "Auto Scaling groups" },
  { id: "ECR", label: "ECR repositories" },
  { id: "RDS_CLUSTER", label: "RDS / Aurora clusters" }
];

function array(data, field) {
  if (!Array.isArray(data?.[field])) throw new Error(`AWS inventory is missing ${field}.`);
  return data[field];
}

function text(value, field) {
  if (typeof value !== "string" || !value) throw new Error(`AWS inventory is missing ${field}.`);
  return value;
}

export function tagMap(tags) {
  if (tags === undefined) return {};
  if (Array.isArray(tags)) {
    const result = {};
    for (const tag of tags) result[text(tag.Key, "tag key")] = typeof tag.Value === "string" ? tag.Value : text(tag.Value, "tag value");
    return result;
  }
  if (tags && typeof tags === "object" && Object.values(tags).every(value => typeof value === "string")) return tags;
  throw new Error("AWS returned invalid resource tags.");
}

export async function inventory(service, region, account, regions, run) {
  const aws = (name, operation, ...args) => run("aws", [name, operation, ...args, "--region", region, "--output", "json"]);
  const resource = (id, state, tags, extra = {}) => ({
    id: text(id, "resource ID"), kind: service, state: text(state, "resource state"), tags: tagMap(tags), region, ...extra
  });
  switch (service) {
    case "EC2": {
      const response = await aws("ec2", "describe-instances");
      return array(response, "Reservations").flatMap(reservation => array(reservation, "Instances"))
        .filter(instance => instance.State?.Name !== "terminated")
        .map(instance => resource(instance.InstanceId, instance.State?.Name, instance.Tags,
          { references: (instance.BlockDeviceMappings || []).filter(d => d.Ebs?.VolumeId).map(d => ({ kind: "EBS", id: d.Ebs.VolumeId })),
            details: { "Instance type": instance.InstanceType || "Unknown" } }));
    }
    case "EBS": {
      const response = await aws("ec2", "describe-volumes");
      return array(response, "Volumes").map(volume => resource(volume.VolumeId, volume.State, volume.Tags,
        { size: volume.Size, volumeType: volume.VolumeType,
          references: (volume.Attachments || []).map(a => ({ kind: "EC2", id: a.InstanceId })), details: {
          "Volume type": volume.VolumeType || "Unknown", "Provisioned size": `${volume.Size} GiB`
        } }));
    }
    case "EIP": {
      const response = await aws("ec2", "describe-addresses");
      return array(response, "Addresses").map(address => resource(address.AllocationId,
        address.AssociationId ? "associated" : "unassociated", address.Tags, { details: {
          "Public IP": address.PublicIp || "Unknown", "Network interface": address.NetworkInterfaceId || "None reported"
        } }));
    }
    case "NAT": {
      const response = await aws("ec2", "describe-nat-gateways");
      return array(response, "NatGateways").filter(gateway => gateway.State !== "deleted")
        .map(gateway => resource(gateway.NatGatewayId, gateway.State, gateway.Tags, { details: {
          VPC: gateway.VpcId || "Unknown", Subnet: gateway.SubnetId || "Unknown",
          "Connectivity type": gateway.ConnectivityType || "Unknown"
        } }));
    }
    case "SNAPSHOT": {
      const response = await aws("ec2", "describe-snapshots", "--owner-ids", "self");
      return array(response, "Snapshots").map(snapshot => resource(snapshot.SnapshotId, snapshot.State, snapshot.Tags,
        { references: snapshot.VolumeId ? [{ kind: "EBS", id: snapshot.VolumeId }] : [],
          details: { "Source volume": snapshot.VolumeId || "Unknown", "Created at": snapshot.StartTime || "Unknown",
          "Source volume size": `${snapshot.VolumeSize} GiB (not billed snapshot size)` } }));
    }
    case "ELB": {
      const response = await aws("elbv2", "describe-load-balancers");
      const balancers = array(response, "LoadBalancers");
      const tagsByArn = new Map();
      for (let offset = 0; offset < balancers.length; offset += 20) {
        const arns = balancers.slice(offset, offset + 20).map(b => text(b.LoadBalancerArn, "load balancer ARN"));
        const tags = await aws("elbv2", "describe-tags", "--resource-arns", ...arns);
        for (const item of array(tags, "TagDescriptions")) tagsByArn.set(item.ResourceArn, tagMap(array(item, "Tags")));
        if (arns.some(arn => !tagsByArn.has(arn))) throw new Error("AWS omitted load balancer tags.");
      }
      const result = [];
      for (const balancer of balancers) {
        const groups = await aws("elbv2", "describe-target-groups", "--load-balancer-arn", balancer.LoadBalancerArn);
        const count = array(groups, "TargetGroups").length;
        result.push(resource(balancer.LoadBalancerArn, balancer.State?.Code, tagsByArn.get(balancer.LoadBalancerArn), {
          name: balancer.LoadBalancerName, targetGroupCount: count, details: {
            Type: balancer.Type || "Unknown", Scheme: balancer.Scheme || "Unknown", "Target groups": String(count)
          }
        }));
      }
      return result;
    }
    case "RDS": {
      const response = await aws("rds", "describe-db-instances");
      const result = [];
      for (const instance of array(response, "DBInstances")) {
        const tags = await aws("rds", "list-tags-for-resource", "--resource-name", text(instance.DBInstanceArn, "DB instance ARN"));
        result.push(resource(instance.DBInstanceArn, instance.DBInstanceStatus, array(tags, "TagList"), {
          name: instance.DBInstanceIdentifier, deleteProtected: instance.DeletionProtection === true,
          references: instance.DBClusterIdentifier ? [{ kind: "RDS_CLUSTER", name: instance.DBClusterIdentifier }] : [],
          details: { Engine: instance.Engine || "Unknown", "Instance class": instance.DBInstanceClass || "Unknown",
            "Deletion protection": instance.DeletionProtection === true ? "Enabled" : instance.DeletionProtection === false ? "Disabled" : "Unknown",
            "Backup retention": instance.BackupRetentionPeriod === undefined ? "Unknown" : `${instance.BackupRetentionPeriod} days`,
            "Cluster membership": instance.DBClusterIdentifier || "None reported" }
        }));
      }
      return result;
    }
    case "EKS": {
      const response = await aws("eks", "list-clusters");
      const result = [];
      for (const name of array(response, "clusters")) {
        text(name, "EKS cluster name");
        const { cluster } = await aws("eks", "describe-cluster", "--name", name);
        if (!cluster) throw new Error("AWS returned invalid EKS cluster metadata.");
        result.push(resource(cluster.arn, cluster.status, cluster.tags, {
          name: cluster.name, deleteProtected: cluster.deletionProtection === true, details: {
            "Kubernetes version": cluster.version || "Unknown", "Created at": cluster.createdAt || "Unknown",
            "Workload visibility": "Not inspected: no Kubernetes API access"
          }
        }));
      }
      return result;
    }
    case "S3": {
      const response = await aws("s3api", "list-buckets");
      const result = [];
      for (const bucket of array(response, "Buckets")) {
        const name = text(bucket.Name, "bucket name");
        let bucketRegion = bucket.BucketRegion;
        if (!bucketRegion) {
          const location = await aws("s3api", "head-bucket", "--bucket", name, "--expected-bucket-owner", account);
          bucketRegion = text(location.BucketRegion, "bucket region");
        }
        if (!regions.includes(bucketRegion)) continue;
        let tags, inventoryNote;
        try {
          const tagged = await run("aws", ["s3api", "get-bucket-tagging", "--bucket", name,
            "--expected-bucket-owner", account, "--region", bucketRegion, "--output", "json"]);
          tags = array(tagged, "TagSet");
        } catch (error) {
          if (error.awsErrorCode !== "NoSuchTagSet") throw error;
          tags = [];
          inventoryNote = "S3 explicitly returned NoSuchTagSet: this bucket has no tag set. Lifecycle is unverified.";
        }
        const partition = bucketRegion.startsWith("cn-") ? "aws-cn" : bucketRegion.startsWith("us-gov-") ? "aws-us-gov" : "aws";
        result.push(resource(`arn:${partition}:s3:::${name}`, "exists", tags, {
          name, region: bucketRegion, inventoryNote, details: {
            "Created at": bucket.CreationDate || "Unknown", "Object contents": "Not read",
            "Storage, versions and retention": "Not inspected; bucket size and cost are unknown"
          }
        }));
      }
      return result;
    }
    case "LOGS": {
      const response = await aws("logs", "describe-log-groups");
      const result = [];
      for (const group of array(response, "logGroups")) {
        const arn = text(group.logGroupArn || group.arn?.replace(/:\*$/, ""), "log group ARN");
        const tagged = await aws("logs", "list-tags-for-resource", "--resource-arn", arn);
        if (!tagged.tags || typeof tagged.tags !== "object") throw new Error("AWS omitted log group tags.");
        result.push(resource(arn, "exists", tagged.tags, {
          name: group.logGroupName, retentionDays: group.retentionInDays ?? null, details: {
            Retention: group.retentionInDays === undefined ? "Never expires" : `${group.retentionInDays} days`,
            "Stored bytes": group.storedBytes === undefined ? "Unknown" : String(group.storedBytes),
            "Log contents": "Not read"
          }
        }));
      }
      return result;
    }
    case "ECS": {
      const clusters = await aws("ecs", "list-clusters");
      const result = [];
      for (const cluster of array(clusters, "clusterArns")) {
        text(cluster, "ECS cluster ARN");
        const response = await aws("ecs", "list-services", "--cluster", cluster);
        const arns = array(response, "serviceArns");
        for (let offset = 0; offset < arns.length; offset += 10) {
          const batch = arns.slice(offset, offset + 10);
          const described = await aws("ecs", "describe-services", "--cluster", cluster, "--services", ...batch, "--include", "TAGS");
          if (array(described, "failures").length) throw new Error("ECS could not describe every selected service.");
          const services = array(described, "services");
          if (services.length !== batch.length) throw new Error("ECS omitted service details.");
          for (const service of services) result.push(resource(service.serviceArn, service.status,
            (service.tags || []).map(tag => ({ Key: tag.key, Value: tag.value })), {
              name: service.serviceName, details: { Cluster: cluster, "Desired tasks": String(service.desiredCount),
                "Running tasks": String(service.runningCount), "Task definitions": "Not read" }
            }));
        }
      }
      return result;
    }
    case "LAMBDA": {
      const response = await aws("lambda", "list-functions");
      const result = [];
      for (const fn of array(response, "Functions")) {
        const tagged = await aws("lambda", "list-tags", "--resource", text(fn.FunctionArn, "Lambda ARN"));
        if (!tagged.Tags || typeof tagged.Tags !== "object") throw new Error("AWS omitted Lambda tags.");
        result.push(resource(fn.FunctionArn, "exists", tagged.Tags, { name: fn.FunctionName,
          details: { Runtime: fn.Runtime || "Container image", "Memory": `${fn.MemorySize} MiB`, "Code and environment": "Not read" } }));
      }
      return result;
    }
    case "ASG": {
      const response = await aws("autoscaling", "describe-auto-scaling-groups");
      return array(response, "AutoScalingGroups").map(group => resource(group.AutoScalingGroupARN, "exists", group.Tags, {
        name: group.AutoScalingGroupName, details: { "Desired capacity": String(group.DesiredCapacity),
          "Minimum capacity": String(group.MinSize), "Maximum capacity": String(group.MaxSize), "Scaling policies": "Not inspected" }
      }));
    }
    case "ECR": {
      const response = await aws("ecr", "describe-repositories");
      const result = [];
      for (const repository of array(response, "repositories")) {
        const tagged = await aws("ecr", "list-tags-for-resource", "--resource-arn", text(repository.repositoryArn, "ECR ARN"));
        result.push(resource(repository.repositoryArn, "exists", array(tagged, "tags"), {
          name: repository.repositoryName, details: { "Created at": repository.createdAt || "Unknown",
            "Images and deployment consumers": "Not read; repository emptiness is unknown" }
        }));
      }
      return result;
    }
    case "RDS_CLUSTER": {
      const response = await aws("rds", "describe-db-clusters");
      const result = [];
      for (const cluster of array(response, "DBClusters")) {
        const tagged = await aws("rds", "list-tags-for-resource", "--resource-name", text(cluster.DBClusterArn, "RDS cluster ARN"));
        result.push(resource(cluster.DBClusterArn, cluster.Status, array(tagged, "TagList"), {
          name: cluster.DBClusterIdentifier, deleteProtected: cluster.DeletionProtection === true,
          details: { Engine: cluster.Engine || "Unknown", "DB members": String(array(cluster, "DBClusterMembers").length),
            "Deletion protection": cluster.DeletionProtection === true ? "Enabled" : "Not enabled",
            "Backup retention": `${cluster.BackupRetentionPeriod} days` }
        }));
      }
      return result;
    }
    default: throw new Error(`Unsupported AWS service: ${service}.`);
  }
}
