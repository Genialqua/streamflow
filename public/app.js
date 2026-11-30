(function () {
  'use strict'

  angular.module('frameApp', []).controller('CatalogController', ['$http', '$timeout', '$sce', '$interval', '$scope', function ($http, $timeout, $sce, $interval, $scope) {
    var vm = this
    vm.config = { title: 'FRAME', quality: 'auto' }
    vm.videos = []
    vm.categories = ['All']
    vm.activeCategory = 'All'
    vm.query = ''
    vm.loading = true
    vm.error = ''
    vm.showDiagnostics = false
    vm.featured = null
    vm.activeVideo = null
    vm.isPlaying = false
    vm.jobs = []
    vm.jobsLoading = true
    vm.jobsError = ''
    vm.selectedFile = null
    vm.selectedFormat = 'mp4'
    vm.selectedProfile = 'balanced'
    vm.uploading = false
    vm.uploadError = ''
    vm.accessLocked = true
    vm.accessConfigured = true
    vm.accessKey = ''
    vm.accessError = ''
    vm.unlocking = false
    var retryTimer
    var hlsPlayer
    var jobsPoller

    $http.get('/api/config').then(function (response) { vm.config = response.data })

    vm.refresh = function () {
      if (retryTimer) $timeout.cancel(retryTimer)
      vm.loading = true
      vm.error = ''
      var params = { params: { q: vm.query, category: vm.activeCategory } }
      $http.get('/api/videos', params).then(function (response) {
        vm.videos = response.data.videos
        vm.categories = response.data.categories
        vm.featured = vm.videos.find(function (video) { return video.featured }) || vm.videos[0] || null
        vm.loading = false
      }).catch(function (error) {
        if (error.status === 503) {
          retryTimer = $timeout(vm.refresh, error.data && error.data.retryAfterMs || 350)
          return
        }
        vm.loading = false
        vm.error = 'We could not reach the catalog. Check the server and try again.'
      })
    }

    vm.setCategory = function (category) {
      vm.activeCategory = category
      vm.refresh()
    }
    vm.focusSearch = function () { document.getElementById('catalog-search').focus() }
    vm.destroyHlsPlayer = function () {
      if (hlsPlayer) {
        hlsPlayer.destroy()
        hlsPlayer = null
      }
    }
    vm.play = function (video) {
      vm.destroyHlsPlayer()
      vm.activeVideo = video
      vm.isPlaying = true
      vm.streamUrl = $sce.trustAsResourceUrl('https://storage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4')
    }
    vm.playProcessed = function (job, asset) {
      vm.destroyHlsPlayer()
      vm.activeVideo = { title: job.originalFilename, category: 'Processed output', year: new Date(job.createdAt).getFullYear() }
      vm.isPlaying = true
      vm.streamUrl = $sce.trustAsResourceUrl(asset.url)
      if (asset.filename === 'master.m3u8') {
        $timeout(function () {
          var player = document.querySelector('.player-screen video')
          if (!player) return
          if (window.Hls && window.Hls.isSupported()) {
            hlsPlayer = new window.Hls({ enableWorker: true })
            hlsPlayer.loadSource(asset.url)
            hlsPlayer.attachMedia(player)
          } else {
            player.src = asset.url
          }
        })
      }
    }
    vm.showDetails = function (video) { vm.destroyHlsPlayer(); vm.activeVideo = video; vm.isPlaying = false }
    vm.closePlayer = function () { vm.destroyHlsPlayer(); vm.activeVideo = null; vm.isPlaying = false }
    vm.closeModal = function (event) { if (event.target === event.currentTarget) vm.closePlayer() }

    vm.loadJobs = function () {
      if (vm.accessLocked) return
      $http.get('/api/jobs').then(function (response) {
        vm.jobs = response.data.jobs
        vm.jobsLoading = false
        vm.jobsError = ''
      }).catch(function () {
        vm.jobsLoading = false
        vm.jobsError = vm.jobs.length ? '' : 'The job service is unavailable. Check the server, Neon, and Blob configuration.'
      })
    }
    vm.submitUpload = function () {
      if (!vm.selectedFile || vm.uploading) return
      vm.uploading = true
      vm.uploadError = ''
      var file = vm.selectedFile
      var params = '?format=' + encodeURIComponent(vm.selectedFormat) + '&profile=' + encodeURIComponent(vm.selectedProfile)
      $http.post('/api/jobs' + params, file, {
        headers: { 'Content-Type': file.type, 'X-File-Name': encodeURIComponent(file.name) },
        transformRequest: angular.identity,
      }).then(function (response) {
        vm.jobs.unshift(response.data.job)
        vm.selectedFile = null
        document.getElementById('video-upload-input').value = ''
      }).catch(function (error) {
        vm.uploadError = error.data && error.data.error || 'The video could not be added to the queue.'
      }).finally(function () { vm.uploading = false })
    }
    vm.thumbnailFor = function (job) {
      var thumbnail = (job.outputAssets || []).find(function (asset) { return asset.filename === 'thumbnail.jpg' })
      return thumbnail && thumbnail.url
    }
    vm.formatLabel = function (format) { return ({ mp4: 'MP4 · H.264', webm: 'WebM · VP9', hls: 'Adaptive HLS' })[format] || format }
    vm.profileLabel = function (profile) { return ({ compact: 'Compact', balanced: 'Balanced', quality: 'High quality' })[profile] || 'Balanced' }
    vm.formatDuration = function (seconds) {
      var total = Math.max(0, Math.floor(seconds))
      return Math.floor(total / 60) + ':' + String(total % 60).padStart(2, '0')
    }
    vm.formatBytes = function (bytes) {
      if (!bytes) return ''
      var units = ['B', 'KB', 'MB', 'GB']
      var index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
      return (bytes / Math.pow(1024, index)).toFixed(index ? 1 : 0) + ' ' + units[index]
    }
    vm.outputSize = function (job) {
      return (job.outputAssets || []).filter(function (asset) { return asset.filename !== 'thumbnail.jpg' }).reduce(function (total, asset) { return total + (asset.sizeBytes || 0) }, 0)
    }
    vm.sizeDelta = function (job) {
      var sourceBytes = Number(job.sourceMetadata.sizeBytes || job.settings.sizeBytes)
      var outputBytes = vm.outputSize(job)
      if (!sourceBytes || !outputBytes) return ''
      var percent = Math.round((1 - outputBytes / sourceBytes) * 100)
      return percent >= 0 ? percent + '% smaller' : Math.abs(percent) + '% larger'
    }

    vm.loadStudioSession = function () {
      $http.get('/api/session').then(function (response) {
        vm.accessLocked = response.data.required && !response.data.authenticated
        vm.accessConfigured = response.data.configured
        if (!vm.accessLocked) vm.loadJobs()
      }).catch(function () {
        vm.accessLocked = true
        vm.accessConfigured = false
        vm.accessError = 'Studio access could not be checked. Try again after the server is available.'
      })
    }
    vm.unlockStudio = function () {
      if (vm.unlocking || !vm.accessKey) return
      vm.unlocking = true
      vm.accessError = ''
      $http.post('/api/session', { key: vm.accessKey }).then(function () {
        vm.accessLocked = false
        vm.accessKey = ''
        vm.loadJobs()
      }).catch(function (error) {
        vm.accessError = error.data && error.data.error || 'Could not unlock FRAME Studio.'
      }).finally(function () { vm.unlocking = false })
    }

    var onFileInputChange = function (event) {
      if (!event.target || event.target.id !== 'video-upload-input') return
      $scope.$applyAsync(function () {
        vm.selectedFile = event.target.files && event.target.files[0] || null
        vm.uploadError = ''
      })
    }
    document.addEventListener('change', onFileInputChange)
    vm.loadStudioSession()
    jobsPoller = $interval(vm.loadJobs, 2500)
    $scope.$on('$destroy', function () {
      if (retryTimer) $timeout.cancel(retryTimer)
      if (jobsPoller) $interval.cancel(jobsPoller)
      document.removeEventListener('change', onFileInputChange)
      vm.destroyHlsPlayer()
    })

    document.addEventListener('keydown', function (event) {
      if (event.key === '/' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
        event.preventDefault()
        vm.$applyAsync(vm.focusSearch)
      }
      if (event.key === 'Escape') vm.$applyAsync(vm.closePlayer)
    })

    vm.refresh()
  }])
}())
