// Alerts by email: container restarts, server errors, the app's memory, and database storage.

@description('Prefix for alert rule names, such as groundtruth-prod.')
param namePrefix string

@description('Action group name.')
param actionGroupName string

@description('Action group short name, up to 12 characters, shown in notifications.')
@maxLength(12)
param actionGroupShortName string

@description('Email address that receives alerts.')
param alertEmail string

@description('Tags for every resource.')
param tags { *: string }

@description('Container app to watch. Empty skips the app alerts (first deployment, before the app exists).')
param containerAppId string

@description('5xx responses in 5 minutes above which the server-error alert fires.')
param serverErrorThreshold int

@description('Percentage of the container\'s memory above which the memory alert fires, for its description.')
param memoryThresholdPercent int

@description('That percentage of the container\'s memory, in bytes.')
param memoryThresholdBytes int

@description('PostgreSQL server to watch.')
param postgresServerId string

@description('Storage percentage above which the database storage alert fires.')
param postgresStorageThresholdPercent int

resource actionGroup 'Microsoft.Insights/actionGroups@2023-01-01' = {
  name: actionGroupName
  location: 'global'
  tags: tags
  properties: {
    groupShortName: actionGroupShortName
    enabled: true
    emailReceivers: [
      {
        name: 'operations'
        emailAddress: alertEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

// RestartCount is a running count per replica. The alert fires when any replica of the app has restarted and
// resolves when that replica is replaced (a deployment or a revision restart).
resource restartAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(containerAppId)) {
  name: 'alert-${namePrefix}-app-restarts'
  location: 'global'
  tags: tags
  properties: {
    description: 'The app container restarted: a crash, an out-of-memory kill, or failed liveness probes. See docs/operations.md, "The app will not start".'
    severity: 1
    enabled: true
    scopes: [
      containerAppId
    ]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'restarts'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'RestartCount'
          operator: 'GreaterThan'
          threshold: 0
          timeAggregation: 'Maximum'
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

resource serverErrorAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(containerAppId)) {
  name: 'alert-${namePrefix}-app-5xx'
  location: 'global'
  tags: tags
  properties: {
    description: 'The app returned more than ${serverErrorThreshold} server errors (5xx) in 5 minutes. A 503 from the ingress usually means /readyz is failing: check the database.'
    severity: 2
    enabled: true
    scopes: [
      containerAppId
    ]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'server-errors'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'Requests'
          dimensions: [
            {
              name: 'statusCodeCategory'
              operator: 'Include'
              values: [
                '5xx'
              ]
            }
          ]
          operator: 'GreaterThan'
          threshold: serverErrorThreshold
          timeAggregation: 'Total'
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

// WorkingSetBytes is the container's memory in use. The heap limit is 75 percent of the memory, so the alert fires when
// the heap is close to full, before the process runs out of it.
resource memoryAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(containerAppId)) {
  name: 'alert-${namePrefix}-app-memory'
  location: 'global'
  tags: tags
  properties: {
    description: 'The app container is using more than ${memoryThresholdPercent} percent of its memory. See docs/operations.md, "The app runs out of memory".'
    severity: 2
    enabled: true
    scopes: [
      containerAppId
    ]
    evaluationFrequency: 'PT1M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'memory'
          metricNamespace: 'Microsoft.App/containerApps'
          metricName: 'WorkingSetBytes'
          operator: 'GreaterThan'
          threshold: memoryThresholdBytes
          timeAggregation: 'Maximum'
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

resource databaseStorageAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = {
  name: 'alert-${namePrefix}-db-storage'
  location: 'global'
  tags: tags
  properties: {
    description: 'Database storage is above ${postgresStorageThresholdPercent} percent. See docs/operations.md, "The database is full or slow".'
    severity: 2
    enabled: true
    scopes: [
      postgresServerId
    ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          criterionType: 'StaticThresholdCriterion'
          name: 'storage'
          metricNamespace: 'Microsoft.DBforPostgreSQL/flexibleServers'
          metricName: 'storage_percent'
          operator: 'GreaterThan'
          threshold: postgresStorageThresholdPercent
          timeAggregation: 'Maximum'
        }
      ]
    }
    autoMitigate: true
    actions: [
      {
        actionGroupId: actionGroup.id
      }
    ]
  }
}

output actionGroupId string = actionGroup.id
