// PostgreSQL Flexible Server 16 with private access only: injected into its own subnet, resolved through a private
// DNS zone linked to the virtual network, no public endpoint. TLS is required. Backups are automatic.

@description('Server name: lowercase letters, digits, and hyphens, globally unique.')
param serverName string

@description('Region.')
param location string

@description('Tags for every resource.')
param tags { *: string }

@description('Virtual network to link the private DNS zone to.')
param vnetId string

@description('Delegated subnet for the server.')
param subnetId string

@description('Administrator login. It cannot be changed after the server exists.')
param adminLogin string

@secure()
@description('Administrator password. Required to create the server; empty keeps the current password.')
param adminPassword string = ''

@description('Database the app uses.')
param databaseName string

@description('Compute size, such as Standard_B2s or Standard_D2ds_v5.')
param skuName string

@description('Compute tier. High availability needs GeneralPurpose or MemoryOptimized.')
@allowed([
  'Burstable'
  'GeneralPurpose'
  'MemoryOptimized'
])
param skuTier string

@description('Storage in GiB. It can grow but never shrink.')
param storageSizeGB int

@description('Days of automated backups to keep (point-in-time restore window).')
@minValue(7)
@maxValue(35)
param backupRetentionDays int

@description('Keep backups in the paired region as well. Only settable when the server is created.')
param geoRedundantBackup bool

@description('High availability mode.')
@allowed([
  'Disabled'
  'ZoneRedundant'
  'SameZone'
])
param highAvailabilityMode string

@description('Maintenance day, 0 (Sunday) to 6 (Saturday), in UTC.')
@minValue(0)
@maxValue(6)
param maintenanceDayOfWeek int

@description('Maintenance start hour in UTC.')
@minValue(0)
@maxValue(23)
param maintenanceStartHour int

@description('Log Analytics workspace for server metrics.')
param workspaceId string

// The zone name must end in .postgres.database.azure.com and differ from the server's own name.
resource dnsZone 'Microsoft.Network/privateDnsZones@2024-06-01' = {
  name: '${serverName}.private.postgres.database.azure.com'
  location: 'global'
  tags: tags
}

resource dnsZoneLink 'Microsoft.Network/privateDnsZones/virtualNetworkLinks@2024-06-01' = {
  parent: dnsZone
  name: 'link-${last(split(vnetId, '/'))}'
  location: 'global'
  tags: tags
  properties: {
    registrationEnabled: false
    virtualNetwork: {
      id: vnetId
    }
  }
}

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2025-08-01' = {
  name: serverName
  location: location
  tags: tags
  sku: {
    name: skuName
    tier: skuTier
  }
  properties: {
    version: '16'
    administratorLogin: adminLogin
    administratorLoginPassword: empty(adminPassword) ? null : adminPassword
    authConfig: {
      activeDirectoryAuth: 'Disabled'
      passwordAuth: 'Enabled'
    }
    storage: {
      storageSizeGB: storageSizeGB
      autoGrow: 'Enabled'
    }
    backup: {
      backupRetentionDays: backupRetentionDays
      geoRedundantBackup: geoRedundantBackup ? 'Enabled' : 'Disabled'
    }
    highAvailability: {
      mode: highAvailabilityMode
    }
    // A server injected into a subnet has no public endpoint. publicNetworkAccess is left out on purpose: the API
    // supports it only for servers outside a virtual network and reports Disabled for this one.
    network: {
      delegatedSubnetResourceId: subnetId
      privateDnsZoneArmResourceId: dnsZone.id
    }
    maintenanceWindow: {
      customWindow: 'Enabled'
      dayOfWeek: maintenanceDayOfWeek
      startHour: maintenanceStartHour
      startMinute: 0
    }
  }
  // The server resolves its own name through the zone, so the link must exist before the server.
  dependsOn: [
    dnsZoneLink
  ]
}

// Explicit so a portal change cannot silently weaken them. Applied one at a time: the server accepts one
// configuration change at a time.
var serverParameters = [
  {
    name: 'require_secure_transport'
    value: 'on'
  }
  {
    name: 'ssl_min_protocol_version'
    value: 'TLSv1.2'
  }
]

@batchSize(1)
resource configurations 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2025-08-01' = [
  for parameter in serverParameters: {
    parent: server
    name: parameter.name
    properties: {
      value: parameter.value
      source: 'user-override'
    }
  }
]

resource database 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2025-08-01' = {
  parent: server
  name: databaseName
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
  dependsOn: [
    configurations
  ]
}

// Metrics only. Server logs can contain values from failed statements, so they stay off unless needed for an
// investigation (docs/operations.md).
resource diagnostics 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = {
  name: 'to-log-analytics'
  scope: server
  properties: {
    workspaceId: workspaceId
    metrics: [
      {
        category: 'AllMetrics'
        enabled: true
      }
    ]
  }
}

output id string = server.id
output name string = server.name
output fqdn string = server.properties.fullyQualifiedDomainName
output databaseName string = database.name
