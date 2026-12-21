angular.module("agenda").controller("DeleteContactController", ["$uibModalInstance", function ($uibModalInstance) {
  this.accept = function () { $uibModalInstance.close(true); };
}]);
