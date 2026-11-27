(function () {
  'use strict'

  angular.module('frameApp', []).controller('CatalogController', ['$http', '$timeout', '$sce', function ($http, $timeout, $sce) {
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
    var retryTimer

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
    vm.play = function (video) {
      vm.activeVideo = video
      vm.isPlaying = true
      vm.streamUrl = $sce.trustAsResourceUrl('https://storage.googleapis.com/gtv-videos-bucket/sample/ForBiggerEscapes.mp4')
    }
    vm.showDetails = function (video) { vm.activeVideo = video; vm.isPlaying = false }
    vm.closePlayer = function () { vm.activeVideo = null; vm.isPlaying = false }
    vm.closeModal = function (event) { if (event.target === event.currentTarget) vm.closePlayer() }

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
